import { NextResponse } from 'next/server';
import { pickRealName, realName } from '@/lib/contacts/real-name';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { findOrCreateNumberConversation } from '@/lib/conversations/number-conversation';
import { findExistingContact } from '@/lib/contacts/dedupe';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import {
  resolveWahaPhoneNumber,
  getWahaProfilePicture,
  extractWahaMessageId,
  mapWahaAckToStatus,
  findMessageByWahaId,
  WAHA_STATUS_PRIORITY,
} from '@/lib/waha/client';
import { mirrorWahaInboundMedia } from '@/lib/waha/mirror-media';

// ============================================================
// Storm-proof WAHA Webhook Handler
// 1. Filters broadcasts, groups, newsletters & duplicates BEFORE any DB query.
// 2. Caches `whatsapp_config` per session (including misses) with in-flight dedup.
// 3. Immediately ACKs HTTP 200 and drains DB work through a bounded queue
//    (max concurrency = 2) so WAHA never receives 504s or enters 15x retry storms
//    and Supabase Postgres is never saturated by webhook bursts.
// ============================================================

const seenMessages = new Map<string, number>();
const seenAcks = new Map<string, number>();

function isDuplicateKey(map: Map<string, number>, key: string, ttlMs = 300_000, maxSize = 2000): boolean {
  const now = Date.now();
  if (map.size > maxSize) {
    for (const [k, v] of map.entries()) {
      if (now - v > ttlMs) map.delete(k);
    }
    if (map.size > maxSize * 1.5) {
      map.clear();
    }
  }
  const existing = map.get(key);
  if (existing && now - existing < ttlMs) return true;
  map.set(key, now);
  return false;
}

function isIgnoredJid(jid: string | undefined | null): boolean {
  if (!jid) return false;
  return (
    jid.includes('status@broadcast') ||
    jid.includes('@broadcast') ||
    jid.includes('@g.us') ||
    jid.includes('@newsletter')
  );
}

// Per-session `whatsapp_config` cache (caches both hits and misses)
interface CachedSessionConfig {
  config: any | null;
  expiresAt: number;
}

const sessionConfigCache = new Map<string, CachedSessionConfig>();
const inFlightConfigLookups = new Map<string, Promise<any | null>>();

const CONFIG_HIT_TTL_MS = 60_000;
const CONFIG_MISS_TTL_MS = 120_000;

async function getCachedWahaConfig(session: string): Promise<any | null> {
  const now = Date.now();
  const cached = sessionConfigCache.get(session);
  if (cached && cached.expiresAt > now) {
    return cached.config;
  }

  const inFlight = inFlightConfigLookups.get(session);
  if (inFlight) return inFlight;

  const lookupPromise = (async () => {
    try {
      const db = supabaseAdmin();
      const { data, error } = await db
        .from('whatsapp_config')
        .select('*')
        .eq('phone_number_id', session)
        .eq('waba_id', 'waha')
        .maybeSingle();

      if (error) {
        console.warn(`[waha-webhook] whatsapp_config lookup error for ${session}:`, error.message);
        // Short backoff cache on DB errors to prevent hammering an overloaded DB
        sessionConfigCache.set(session, { config: cached?.config ?? null, expiresAt: Date.now() + 10_000 });
        return cached?.config ?? null;
      }

      sessionConfigCache.set(session, {
        config: data || null,
        expiresAt: Date.now() + (data ? CONFIG_HIT_TTL_MS : CONFIG_MISS_TTL_MS),
      });
      return data || null;
    } finally {
      inFlightConfigLookups.delete(session);
    }
  })();

  inFlightConfigLookups.set(session, lookupPromise);
  return lookupPromise;
}

function invalidateSessionConfigCache(session: string) {
  sessionConfigCache.delete(session);
}

// Bounded async worker queue (protects Node event loop & Supabase Postgres)
type QueuePriority = 'high' | 'low';
interface QueuedJob {
  priority: QueuePriority;
  label: string;
  run: () => Promise<void>;
}

const MAX_CONCURRENCY = 2;
const MAX_QUEUE_SIZE = 250;
const highQueue: QueuedJob[] = [];
const lowQueue: QueuedJob[] = [];
let activeWorkers = 0;

function enqueueWahaJob(priority: QueuePriority, label: string, run: () => Promise<void>): boolean {
  const totalQueued = highQueue.length + lowQueue.length;
  if (totalQueued >= MAX_QUEUE_SIZE) {
    if (priority === 'low') {
      // Drop low-priority ACKs first under extreme load
      return false;
    }
    // Evict oldest low-priority job to make room for high-priority message/session event
    if (lowQueue.length > 0) {
      lowQueue.shift();
    } else {
      return false;
    }
  }

  const job: QueuedJob = { priority, label, run };
  if (priority === 'high') {
    highQueue.push(job);
  } else {
    lowQueue.push(job);
  }
  drainQueue();
  return true;
}

function drainQueue() {
  while (activeWorkers < MAX_CONCURRENCY) {
    const next = highQueue.shift() || lowQueue.shift();
    if (!next) return;
    activeWorkers++;
    void next
      .run()
      .catch((err) => {
        console.error(`[waha-webhook] Async job error (${next.label}):`, err?.message || err);
      })
      .finally(() => {
        activeWorkers = Math.max(0, activeWorkers - 1);
        drainQueue();
      });
  }
}

async function processSessionStatus(session: string, payload: any) {
  invalidateSessionConfigCache(session);
  const db = supabaseAdmin();
  const status = payload?.status; // e.g. 'WORKING', 'SCAN_QR_CODE', 'STOPPED'
  const me = payload?.me;

  let phoneDisplay: string | null = null;
  if (me?.id) {
    const clean = me.id.replace('@c.us', '').replace('@s.whatsapp.net', '');
    phoneDisplay = `+${clean}`;
  }

  const updateData: Record<string, any> = {
    updated_at: new Date().toISOString(),
  };

  if (status === 'WORKING') {
    updateData.status = 'connected';
    updateData.connected_at = new Date().toISOString();
    if (phoneDisplay) updateData.display_phone_number = phoneDisplay;
  } else if (status === 'STOPPED' || status === 'FAILED') {
    updateData.status = 'disconnected';
  }

  await db
    .from('whatsapp_config')
    .update(updateData)
    .eq('phone_number_id', session)
    .eq('waba_id', 'waha');
}

async function processMessageEvent(session: string, payload: any, messageId: string) {
  const config = await getCachedWahaConfig(session);
  if (!config) {
    return;
  }

  const db = supabaseAdmin();
  const accountId = config.account_id;
  const configOwnerUserId = config.user_id;
  const isFromMe = Boolean(payload?.fromMe);
  const rawFrom = payload?.from || '';
  const rawTo = payload?.to || '';
  const targetJid = isFromMe ? rawTo : rawFrom;

  const { phone: formattedPhone, name: resolvedName } = await resolveWahaPhoneNumber(
    session,
    targetJid,
    payload
  );

  const customerDigits = formattedPhone.replace(/\D/g, '');
  if (!customerDigits || targetJid.includes('@g.us') || customerDigits.length < 8) {
    return;
  }

  const hasMedia = Boolean(payload?.hasMedia);
  const rawMediaUrl = payload?.media?.url || payload?.mediaUrl || null;
  let mediaUrl: string | null = null;

  if (rawMediaUrl) {
    const parts = rawMediaUrl.split('/');
    const filename = parts[parts.length - 1];
    if (filename) {
      const fallbackUrl = `/api/waha/media/${encodeURIComponent(session)}/${encodeURIComponent(filename)}`;
      const mirroredUrl = await mirrorWahaInboundMedia({
        accountId,
        session,
        filename,
        mimeType: payload?.media?.mimetype,
      });
      mediaUrl = mirroredUrl || fallbackUrl;
    } else {
      mediaUrl = rawMediaUrl;
    }
  }

  let contentType = 'text';
  const mimetype = payload?.media?.mimetype || '';
  if (hasMedia) {
    if (mimetype.startsWith('video/')) contentType = 'video';
    else if (mimetype.startsWith('audio/')) contentType = 'audio';
    else if (mimetype.startsWith('application/') || mimetype.startsWith('text/')) contentType = 'document';
    else contentType = 'image';
  }

  const contentText =
    payload?.body ||
    (hasMedia
      ? contentType === 'image'
        ? '[Photo]'
        : `[${contentType.charAt(0).toUpperCase() + contentType.slice(1)}]`
      : '');
  const createdAtIso = payload?.timestamp
    ? new Date(payload.timestamp * 1000).toISOString()
    : new Date().toISOString();

  // Find or create Contact
  let contact = await findExistingContact(db, accountId, formattedPhone);

  if (!contact && !isFromMe) {
    const pushName = payload?._data?.notifyName || payload?.pushname || resolvedName || null;
    const displayName = pushName || formattedPhone;
    let avatarUrl: string | null = null;
    try {
      avatarUrl = await getWahaProfilePicture(session, targetJid || formattedPhone);
    } catch {
      // best-effort
    }

    const { data: newContact, error: contactErr } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: configOwnerUserId,
        phone: formattedPhone,
        name: displayName,
        avatar_url: avatarUrl,
      })
      .select()
      .maybeSingle();

    if (newContact) {
      contact = newContact;
    } else if (contactErr) {
      contact = await findExistingContact(db, accountId, formattedPhone);
    }
  }

  if (!contact) {
    return;
  }

  if (!contact.avatar_url && !isFromMe) {
    try {
      const profilePic = await getWahaProfilePicture(session, targetJid || formattedPhone);
      if (profilePic) {
        await db.from('contacts').update({ avatar_url: profilePic }).eq('id', contact.id);
        contact.avatar_url = profilePic;
      }
    } catch {
      // silent
    }
  }

  // On our own messages the push name is ours, not the customer's.
  const newNameCandidate = pickRealName(
    resolvedName,
    ...(isFromMe ? [] : [payload?._data?.notifyName, payload?.pushname])
  );
  if (newNameCandidate && !realName(contact.name)) {
    await db
      .from('contacts')
      .update({ name: newNameCandidate })
      .eq('id', contact.id);
    contact.name = newNameCandidate;
  }

  const { conversation } = await findOrCreateNumberConversation<{ id: string }>(
    db,
    {
      accountId,
      contactId: contact.id,
      numberId: config.id,
      userId: configOwnerUserId,
    },
    'id'
  );

  if (!conversation) {
    return;
  }

  const { error: msgErr } = await db.from('messages').insert({
    conversation_id: conversation.id,
    sender_type: isFromMe ? 'agent' : 'customer',
    content_type: contentType,
    content_text: contentText,
    media_url: mediaUrl,
    message_id: messageId,
    status: isFromMe ? 'sent' : 'delivered',
    created_at: createdAtIso,
  });

  if (msgErr) {
    // WAHA re-sends messages after a reconnect or restart. One we already
    // stored must not mark a chat the agent has read as unread again.
    if (msgErr.code === '23505' && !isFromMe) return;
    console.warn('[waha-webhook] Message insert notice:', msgErr.message);
  }

  // The unread count is only ever changed inside the database (+1 here, 0
  // when an agent reads the chat). Writing back a value read earlier in this
  // function would undo an agent reading the chat in the meantime.
  if (!isFromMe) {
    const { error: bumpErr } = await db.rpc('bump_conversation_on_inbound', {
      p_conversation_id: conversation.id,
      p_last_message_text: contentText,
    });
    if (bumpErr) {
      console.error('[waha-webhook] Failed to bump unread count:', bumpErr.message);
    }
  }

  await db
    .from('conversations')
    .update({
      last_message_text: contentText,
      last_message_at: createdAtIso,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id);

  if (!isFromMe && contentText.trim()) {
    void dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contact.id,
      configOwnerUserId,
      inboundMessageId: messageId,
    }).catch((err) => console.error('[waha-ai-reply] error:', err));
  }
}

async function processAckEvent(
  session: string,
  payload: any,
  rawId: string,
  newStatus: 'sending' | 'sent' | 'delivered' | 'read' | 'failed'
) {
  // Skip completely if this session is not linked to any CRM account
  const config = await getCachedWahaConfig(session);
  if (!config) {
    return;
  }

  const db = supabaseAdmin();
  const messageRow = await findMessageByWahaId(db, rawId);
  if (!messageRow) {
    return;
  }

  const currentPriority = WAHA_STATUS_PRIORITY[messageRow.status] ?? -1;
  const newPriority = WAHA_STATUS_PRIORITY[newStatus] ?? -1;

  if (newStatus !== 'failed' && newPriority <= currentPriority) {
    return;
  }

  const updateData: Record<string, any> = {
    status: newStatus,
  };

  if (newStatus === 'failed') {
    updateData.error_title = 'WhatsApp Web Delivery Failed';
    updateData.error_details = payload?.error || payload?._data?.error || 'Message delivery failed';
  }

  const { error: updateErr } = await db
    .from('messages')
    .update(updateData)
    .eq('id', messageRow.id);

  if (updateErr) {
    console.error('[waha-webhook] Failed to update message status:', updateErr.message);
    return;
  }

  if (messageRow.message_id) {
    const { data: recipient } = await db
      .from('broadcast_recipients')
      .select('id, status')
      .eq('whatsapp_message_id', messageRow.message_id)
      .maybeSingle();

    if (recipient) {
      const recUpdate: Record<string, any> = { status: newStatus };
      if (newStatus === 'delivered') recUpdate.delivered_at = new Date().toISOString();
      if (newStatus === 'read') recUpdate.read_at = new Date().toISOString();
      await db.from('broadcast_recipients').update(recUpdate).eq('id', recipient.id);
    }
  }
}

/**
 * WAHA Webhook Handler
 * Receives incoming messages and session events from WhatsApp Web (WAHA).
 * Always ACKs HTTP 200 fast and executes DB work inside a bounded async queue.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const event = body?.event;
    const session = body?.session;
    const payload = body?.payload;

    if (!session || !event) {
      return NextResponse.json({ status: 'ignored_missing_fields' });
    }

    // 1. Session status updates
    if (event === 'session.status') {
      enqueueWahaJob('high', `session.status:${session}`, () => processSessionStatus(session, payload));
      return NextResponse.json({ status: 'accepted', event: 'session.status' });
    }

    // 2. Incoming and outgoing message events
    if (event === 'message' || event === 'message.any') {
      const isFromMe = Boolean(payload?.fromMe);
      const rawFrom = payload?.from || '';
      const rawTo = payload?.to || '';
      const targetJid = isFromMe ? rawTo : rawFrom;

      // Fast-path filter BEFORE dedup/queue/DB: skip broadcasts, stories, groups, channels
      if (isIgnoredJid(rawFrom) || isIgnoredJid(rawTo) || isIgnoredJid(targetJid)) {
        return NextResponse.json({ status: 'ignored_broadcast_or_group' });
      }

      const extractedId = extractWahaMessageId(payload);
      const messageId = extractedId || payload?.id || `waha_${Date.now()}`;

      // Avoid double-processing since WAHA can emit both 'message' and 'message.any'
      if (isDuplicateKey(seenMessages, `${session}:${messageId}`)) {
        return NextResponse.json({ status: 'duplicate_skipped' });
      }

      // Fast-path negative cache hit: skip DB & queue completely for unconfigured sessions
      const cached = sessionConfigCache.get(session);
      if (cached && cached.expiresAt > Date.now() && !cached.config) {
        return NextResponse.json({ status: 'no_config_found' });
      }

      const queued = enqueueWahaJob('high', `message:${session}`, () =>
        processMessageEvent(session, payload, messageId)
      );
      return NextResponse.json({ status: queued ? 'accepted' : 'shed_overload', messageId });
    }

    // 3. Message acknowledgment (ack) events — ignore group ACKs completely
    if (event === 'message.ack.group') {
      return NextResponse.json({ status: 'ignored_group_ack' });
    }

    if (event === 'message.ack' || event === 'message.status') {
      if (isIgnoredJid(payload?.from) || isIgnoredJid(payload?.to)) {
        return NextResponse.json({ status: 'ignored_group_or_broadcast_ack' });
      }

      const rawAck = payload?.ack ?? payload?._data?.ack;
      const rawAckName = payload?.ackName ?? payload?._data?.ackName;
      const rawId = extractWahaMessageId(payload);

      if (!rawId) {
        return NextResponse.json({ status: 'ignored_missing_ack_id' });
      }

      const newStatus = mapWahaAckToStatus(rawAck, rawAckName);
      if (!newStatus) {
        return NextResponse.json({ status: 'ignored_unknown_ack' });
      }

      if (isDuplicateKey(seenAcks, `${session}:${rawId}:${newStatus}`, 120_000, 3000)) {
        return NextResponse.json({ status: 'duplicate_ack_skipped' });
      }

      // Fast-path negative cache hit
      const cached = sessionConfigCache.get(session);
      if (cached && cached.expiresAt > Date.now() && !cached.config) {
        return NextResponse.json({ status: 'no_config_found' });
      }

      const queued = enqueueWahaJob('low', `ack:${session}`, () =>
        processAckEvent(session, payload, rawId, newStatus)
      );
      return NextResponse.json({ status: queued ? 'accepted' : 'shed_overload', event: 'message.ack' });
    }

    return NextResponse.json({ status: 'ignored_unhandled_event' });
  } catch (err: any) {
    console.error('[waha-webhook] Parse/dispatch error:', err?.message || err);
    // Return 200 even on malformed payloads so WAHA never enters an infinite retry storm
    return NextResponse.json({ status: 'ignored_error' });
  }
}
