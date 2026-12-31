'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  BATCH_SEND_ATTEMPTS,
  batchRetryDelayMs,
} from '@/lib/broadcast-retry';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { fetchAllRows, fetchInChunks } from '@/lib/supabase/fetch-all';
import { nameFallback, realName } from '@/lib/contacts/real-name';
import { WAHA_DISCONNECTED_CODE } from '@/lib/waha/session-codes';
import { BroadcastRecipient, Contact, MessageTemplate } from '@/types';
import {
  isCustomBroadcastTemplate,
  customBroadcastConfigFromTemplate,
  fetchActive24hContactIds,
} from '@/lib/whatsapp/custom-broadcast';

type RecipientWithContact = BroadcastRecipient & {
  template_params?: unknown;
  contact: Contact | null;
};

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export interface AudienceConfig {
  type: 'all' | 'active_24h' | 'tags' | 'custom_field' | 'csv';
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: { phone: string; name?: string }[];
  /** Contacts carrying any of these tags are subtracted from the result. */
  excludeTagIds?: string[];
}

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string; fallback?: string }
  | { type: 'field'; value: string; fallback?: string }
  | { type: 'custom_field'; value: string; fallback?: string }
  | { type: 'date'; value: string; fallback?: string; dateFormat?: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
  /** WhatsApp number to send from (migration 057). Empty = default. */
  whatsappConfigId?: string | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<string>;
  scheduleBroadcast: (payload: BroadcastPayload, scheduledAt: Date) => Promise<string>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Meta rate-limit buffer. 50 per batch (processed with 10 concurrent
 * workers server-side) + 200 ms pause keeps us comfortably under Meta's
 * 80 msg/s per-phone-number rate and under our 60 req/min API limit,
 * while completing a 4 600-recipient broadcast in ~2 minutes.
 */
const SEND_BATCH_SIZE = 50;
const SEND_BATCH_DELAY_MS = 200;

/** `broadcast_recipients` inserts are independent of the send rate. */
const INSERT_BATCH_SIZE = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BroadcastApiResult {
  phone: string;
  /** 'pending': not attempted (WhatsApp Web disconnected) — left to resume. */
  status: 'sent' | 'failed' | 'pending';
  whatsapp_message_id?: string;
  error?: string;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of placeholders. Static, built-in fields,
 * dates, and custom fields resolve with fallback support.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (!v) return '';

    if (v.type === 'static') {
      const val = v.value?.trim();
      return val ? val : (v.fallback ?? '');
    }

    if (v.type === 'date') {
      const now = new Date();
      if (v.value === 'today_iso' || v.dateFormat === 'YYYY-MM-DD') {
        return now.toISOString().split('T')[0];
      }
      if (v.dateFormat === 'MM/DD/YYYY') {
        const d = String(now.getDate()).padStart(2, '0');
        const m = String(now.getMonth() + 1).padStart(2, '0');
        return `${m}/${d}/${now.getFullYear()}`;
      }
      // Default: DD/MM/YYYY
      const d = String(now.getDate()).padStart(2, '0');
      const m = String(now.getMonth() + 1).padStart(2, '0');
      return `${d}/${m}/${now.getFullYear()}`;
    }

    if (v.type === 'field') {
      const rawName = realName(contact.name);
      const firstName = rawName ? rawName.split(/\s+/)[0] : '';
      const fieldMap: Record<string, string | undefined> = {
        name: rawName,
        first_name: firstName,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      };
      const resolved = fieldMap[v.value]?.trim();
      if (resolved) return resolved;
      // WhatsApp rejects an empty variable, so a missing name always needs
      // some word even when no fallback was typed.
      const isName = v.value === 'name' || v.value === 'first_name';
      return isName ? nameFallback(v.fallback) : (v.fallback?.trim() ?? '');
    }

    // custom_field
    const customVal = customValues?.get(v.value)?.trim();
    return customVal ? customVal : (v.fallback ?? '');
  });
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[],
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  if (contactIds.length === 0) return index;

  // Supabase PostgREST caps the .in(...) IN-clause roughly at 1000
  // values. Page through to stay safe.
  const data = await fetchInChunks(contactIds, (slice) =>
    supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice),
  );
  {
    for (const row of data) {
      const bucket = index.get(row.contact_id) ?? new Map<string, string>();
      bucket.set(row.custom_field_id, row.value ?? '');
      index.set(row.contact_id, bucket);
    }
  }
  return index;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function resolveAudience(audience: AudienceConfig): Promise<Contact[]> {
    const supabase = createClient();

    let contacts: Contact[] = [];

    // Every query here pages past PostgREST's 1000-row cap — a 4,000
    // contact tag used to reach only the first 1,000.
    if (audience.type === 'all') {
      contacts = await fetchAllRows<Contact>((from, to) =>
        supabase.from('contacts').select('*').order('id').range(from, to),
      ).catch((err) => {
        throw new Error(`Failed to fetch contacts: ${err.message}`);
      });
    } else if (audience.type === 'active_24h') {
      const activeIds = await fetchActive24hContactIds(supabase, accountId);
      if (activeIds.length > 0) {
        contacts = await fetchInChunks<string, Contact>(activeIds, (ids) =>
          supabase.from('contacts').select('*').in('id', ids),
        ).catch((err) => {
          throw new Error(`Failed to fetch 24h active contacts: ${err.message}`);
        });
      }
    } else if (
      audience.type === 'tags' &&
      audience.tagIds &&
      audience.tagIds.length > 0
    ) {
      const tagIds = audience.tagIds;
      const contactTags = await fetchAllRows<{ contact_id: string }>((from, to) =>
        supabase
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', tagIds)
          .order('id')
          .range(from, to),
      ).catch((err) => {
        throw new Error(`Failed to fetch contact tags: ${err.message}`);
      });

      if (contactTags.length > 0) {
        const uniqueContactIds = [
          ...new Set(contactTags.map((ct) => ct.contact_id)),
        ];
        contacts = await fetchInChunks<string, Contact>(uniqueContactIds, (ids) =>
          supabase.from('contacts').select('*').in('id', ids),
        ).catch((err) => {
          throw new Error(`Failed to fetch contacts: ${err.message}`);
        });
      }
    } else if (audience.type === 'custom_field' && audience.customField) {
      contacts = await resolveCustomFieldAudience(supabase, audience.customField);
    } else if (audience.type === 'csv' && audience.csvContacts) {
      contacts = await upsertCsvContacts(supabase, audience.csvContacts);
    }

    // Apply exclude tags (works across all contact-derived audience
    // types). CSV contacts are synthetic so exclusion doesn't apply.
    if (audience.excludeTagIds && audience.excludeTagIds.length > 0) {
      const excludeTagIds = audience.excludeTagIds;
      const excludeRows = await fetchAllRows<{ contact_id: string }>((from, to) =>
        supabase
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', excludeTagIds)
          .order('id')
          .range(from, to),
      );
      const excludedIds = new Set(excludeRows.map((r) => r.contact_id));
      contacts = contacts.filter((c) => !excludedIds.has(c.id));
    }

    // Always exclude customers who opted out / unsubscribed
    contacts = contacts.filter((c) => !c.is_opted_out);

    // Deduplicate contacts by ID and normalized phone so no recipient
    // ever receives duplicate messages within the same broadcast campaign.
    const seenContactIds = new Set<string>();
    const seenPhoneKeys = new Set<string>();
    const uniqueContacts: Contact[] = [];
    for (const c of contacts) {
      if (!c.id || seenContactIds.has(c.id)) continue;
      const phoneKey = normalizeKey(c.phone ?? '');
      if (phoneKey) {
        if (seenPhoneKeys.has(phoneKey)) continue;
        seenPhoneKeys.add(phoneKey);
      }
      seenContactIds.add(c.id);
      uniqueContacts.push(c);
    }

    return uniqueContacts;
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   *
   * Matching is on the normalized number throughout, so it agrees with
   * the account-wide unique index rather than colliding with it.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: { phone: string; name?: string }[],
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      throw new Error('You are not signed in.');
    }
    if (!accountId) {
      throw new Error('Your profile is not linked to an account.');
    }

    // De-duplicate within the CSV on the NORMALIZED number — the same
    // key the DB's UNIQUE (account_id, phone_normalized) index uses
    // (migration 022). Keyed on the raw string instead, "+1 555-0100"
    // and "15550100" survived as two rows and the insert below died on
    // a 23505, failing the whole broadcast.
    const uniqueByKey = new Map<string, { phone: string; name?: string }>();
    for (const row of csvRows) {
      const key = normalizeKey(row.phone);
      if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row);
    }
    const keys = [...uniqueByKey.keys()];

    // Single round-trip lookup of the contacts already in this ACCOUNT.
    // Scoping to `user_id` missed rows a teammate created on a shared
    // account, so those numbers looked new and their inserts collided
    // with the account-wide unique index.
    const existing = await fetchInChunks<string, Contact>(keys, (chunk) =>
      supabase
        .from('contacts')
        .select('*')
        .eq('account_id', accountId)
        .in('phone_normalized', chunk),
    ).catch((err) => {
      throw new Error(`Failed to look up CSV contacts: ${err.message}`);
    });

    const byKey = new Map<string, Contact>();
    for (const c of existing) {
      const key = normalizeKey(c.phone ?? '');
      if (key) byKey.set(key, c);
    }

    // Insert only missing contacts, in one batch per 200 rows (PostgREST
    // has a default payload cap — 200 keeps individual requests small).
    const missing = keys
      .filter((k) => !byKey.has(k))
      .map((k) => uniqueByKey.get(k)!)
      .map((row) => ({
        user_id: user.id,
        account_id: accountId,
        phone: row.phone,
        name: row.name ?? null,
      }));

    const INSERT_CHUNK = 200;
    for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
      const chunk = missing.slice(i, i + INSERT_CHUNK);
      const { data: inserted, error: insertErr } = await supabase
        .from('contacts')
        .insert(chunk)
        .select();
      if (insertErr) {
        throw new Error(`Failed to create CSV contacts: ${insertErr.message}`);
      }
      for (const c of (inserted ?? []) as Contact[]) {
        const key = normalizeKey(c.phone ?? '');
        if (key) byKey.set(key, c);
      }
    }

    // Preserve input order so analytics roughly matches the CSV order.
    return keys
      .map((k) => byKey.get(k))
      .filter((c): c is Contact => Boolean(c));
  }

  async function resolveCustomFieldAudience(
    supabase: ReturnType<typeof createClient>,
    filter: CustomFieldFilter,
  ): Promise<Contact[]> {
    const { fieldId, operator, value } = filter;

    // Build the WHERE clause for the operator. PostgREST supports
    // eq/neq/ilike via the query builder — use ilike with wildcards
    // for "contains" so the match is case-insensitive.
    const matches = await fetchAllRows<{ contact_id: string }>((from, to) => {
      let query = supabase
        .from('contact_custom_values')
        .select('contact_id')
        .eq('custom_field_id', fieldId);

      if (operator === 'is') query = query.eq('value', value);
      else if (operator === 'is_not') query = query.neq('value', value);
      else if (operator === 'contains') query = query.ilike('value', `%${value}%`);
      return query.order('id').range(from, to);
    }).catch((err) => {
      throw new Error(`Custom-field filter failed: ${err.message}`);
    });

    const contactIds = [...new Set(matches.map((m) => m.contact_id))];
    if (contactIds.length === 0) return [];

    return fetchInChunks<string, Contact>(contactIds, (ids) =>
      supabase.from('contacts').select('*').in('id', ids),
    ).catch((err) => {
      throw new Error(`Failed to fetch contacts: ${err.message}`);
    });
  }

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<string> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error('You are not signed in.');
      }
      if (!accountId) {
        throw new Error('Your profile is not linked to an account.');
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const contacts = await resolveAudience(payload.audience);

      if (contacts.length === 0) {
        throw new Error('No contacts found for this audience.');
      }

      const isCustomMessage = isCustomBroadcastTemplate(payload.template.name);
      const customMessageConfig = isCustomMessage
        ? customBroadcastConfigFromTemplate(payload.template, payload.headerMediaUrl)
        : undefined;

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          whatsapp_config_id: payload.whatsappConfigId || null,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
            ...(payload.headerMediaUrl?.trim()
              ? { headerMediaUrl: payload.headerMediaUrl.trim() }
              : {}),
            ...(customMessageConfig ? { customMessage: customMessageConfig } : {}),
          },
          status: 'sending',
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          `Failed to create broadcast: ${broadcastError?.message ?? 'unknown error'}`,
        );
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      // Custom values are fetched BEFORE the insert so each row can
      // carry its resolved template params. Those params are what makes
      // the campaign resumable server-side (issue #472): the send loop
      // below runs in this browser tab, and if the tab goes away the
      // only record of what {{1}} should be for each contact is this
      // column. Resolving once here also means the resume sends exactly
      // what this pass would have.
      setProgress(20);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id),
      );
      const paramsByContact = new Map(
        contacts.map((contact) => [
          contact.id,
          resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id),
          ),
        ]),
      );
      const recipientRows = contacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
        template_params: paramsByContact.get(contact.id) ?? [],
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          // Previous impl logged and marched on — the broadcast then ran
          // with an incomplete recipient set, so webhook status updates
          // couldn't find some rows and the aggregate counts drifted.
          // Flip the broadcast to failed so the user sees the problem
          // immediately, then throw to abort the send loop.
          await supabase
            .from('broadcasts')
            .update({
              status: 'failed',
              failed_count: contacts.length,
            })
            .eq('id', broadcast.id);
          throw new Error(
            `Failed to insert recipient batch ${i / INSERT_BATCH_SIZE + 1}: ${recipientError.message}`,
          );
        }
      }

      // ── Step 4: Fetch recipients back (joined contact) ────────────
      setProgress(30);
      const recipients = await fetchAllRows<RecipientWithContact>((from, to) =>
        supabase
          .from('broadcast_recipients')
          .select('*, contact:contacts(*)')
          .eq('broadcast_id', broadcast.id)
          .order('id')
          .range(from, to),
      ).catch(() => {
        throw new Error('Failed to fetch broadcast recipients');
      });

      let failedCount = 0;
      const totalRecipients = recipients.length;

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const messageParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      // Set when WhatsApp Web drops: the rest stay pending for Resume.
      let stoppedReason: string | null = null;

      for (let i = 0; i < recipients.length; i += SEND_BATCH_SIZE) {
        const batch = recipients.slice(i, i + SEND_BATCH_SIZE);

        const apiRecipients = batch
          .filter((r) => r.contact?.phone)
          .map((r) => ({
            phone: r.contact!.phone as string,
            // Read back off the row rather than re-resolved, so this
            // pass and any later resume send identical params.
            params: Array.isArray(r.template_params) ? r.template_params : [],
            ...(messageParams ? { messageParams } : {}),
          }));

        if (apiRecipients.length === 0) continue;

        try {
          // Send the batch, waiting out a 429 rather than writing the
          // whole batch off as failed. Only 429 is replayed — see
          // batchRetryDelayMs for why nothing else can be.
          let data: { error?: string; code?: string; results?: BroadcastApiResult[] } = {};
          let disconnected = false;
          for (let attempt = 1; ; attempt++) {
            const res = await fetch('/api/whatsapp/broadcast', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                broadcast_id: broadcast.id,
                recipients: apiRecipients,
                template_name: payload.template.name,
                template_language: payload.template.language ?? 'en_US',
                whatsapp_config_id: payload.whatsappConfigId || null,
                ...(customMessageConfig ? { custom_message: customMessageConfig } : {}),
              }),
            });

            data = await res.json();
            if (res.ok) break;
            if (data.code === WAHA_DISCONNECTED_CODE) {
              disconnected = true;
              break;
            }

            const retryIn =
              attempt < BATCH_SEND_ATTEMPTS
                ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
                : null;
            if (retryIn === null) {
              throw new Error(data.error || 'Broadcast API request failed');
            }
            await sleep(retryIn);
          }

          if (disconnected || data.code === WAHA_DISCONNECTED_CODE) {
            stoppedReason = data.error || 'WhatsApp Web is disconnected.';
          }
          if (disconnected) break;

          const resultsByPhone = new Map<string, BroadcastApiResult>();
          for (const r of (data.results ?? []) as BroadcastApiResult[]) {
            resultsByPhone.set(r.phone, r);
          }

          await Promise.all(
            batch.map(async (recipient) => {
              const phone = recipient.contact?.phone;
              const result = phone ? resultsByPhone.get(phone) : undefined;

              if (!result) {
                failedCount++;
                await supabase
                  .from('broadcast_recipients')
                  .update({
                    status: 'failed',
                    error_message: 'No phone number on contact',
                  })
                  .eq('id', recipient.id);
                return;
              }

              if (result.status === 'pending') return;

              if (result.status === 'sent') {
                await supabase
                  .from('broadcast_recipients')
                  .update({
                    status: 'sent',
                    sent_at: new Date().toISOString(),
                    whatsapp_message_id: result.whatsapp_message_id ?? null,
                    error_message: null,
                  })
                  .eq('id', recipient.id);
              } else {
                failedCount++;
                await supabase
                  .from('broadcast_recipients')
                  .update({
                    status: 'failed',
                    error_message: result.error ?? 'Unknown error',
                  })
                  .eq('id', recipient.id);
              }
            }),
          );
        } catch (err) {
          await Promise.all(
            batch.map(async (recipient) => {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message:
                    err instanceof Error ? err.message : 'Unknown error',
                })
                .eq('id', recipient.id);
            }),
          );
        }

        if (stoppedReason) break;

        const progressPct =
          30 + Math.round(((i + batch.length) / totalRecipients) * 60);
        setProgress(progressPct);

        if (i + SEND_BATCH_SIZE < recipients.length) {
          await sleep(SEND_BATCH_DELAY_MS);
        }
      }

      // ── Step 5: Finalize status ───────────────────────────────────
      // Aggregate counts are maintained by the DB trigger (migration
      // 003); we only flip the final status here.
      setProgress(95);
      const finalStatus =
        stoppedReason || failedCount === totalRecipients ? 'failed' : 'sent';
      await supabase
        .from('broadcasts')
        .update({ status: finalStatus })
        .eq('id', broadcast.id);
      if (stoppedReason) {
        // Unsent recipients are still 'pending' — the broadcast page offers Resume.
        throw new Error(stoppedReason);
      }

      setProgress(100);
      return broadcast.id;
    } finally {
      setIsProcessing(false);
    }
  }

  async function scheduleBroadcast(
    payload: BroadcastPayload,
    scheduledAt: Date,
  ): Promise<string> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error('You are not signed in.');
      }
      if (!accountId) {
        throw new Error('Your profile is not linked to an account.');
      }

      setProgress(10);
      const contacts = await resolveAudience(payload.audience);
      if (contacts.length === 0) {
        throw new Error('No contacts found for this audience.');
      }

      const isCustomMessage = isCustomBroadcastTemplate(payload.template.name);
      const customMessageConfig = isCustomMessage
        ? customBroadcastConfigFromTemplate(payload.template, payload.headerMediaUrl)
        : undefined;

      setProgress(30);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          whatsapp_config_id: payload.whatsappConfigId || null,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
            ...(payload.headerMediaUrl?.trim()
              ? { headerMediaUrl: payload.headerMediaUrl.trim() }
              : {}),
            ...(customMessageConfig ? { customMessage: customMessageConfig } : {}),
          },
          scheduled_at: scheduledAt.toISOString(),
          status: 'scheduled',
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          `Failed to schedule broadcast: ${broadcastError?.message ?? 'unknown error'}`,
        );
      }

      setProgress(50);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id),
      );
      const paramsByContact = new Map(
        contacts.map((contact) => [
          contact.id,
          resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id),
          ),
        ]),
      );
      const recipientRows = contacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
        template_params: paramsByContact.get(contact.id) ?? [],
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          await supabase
            .from('broadcasts')
            .update({
              status: 'failed',
              failed_count: contacts.length,
            })
            .eq('id', broadcast.id);
          throw new Error(
            `Failed to insert recipient batch ${i / INSERT_BATCH_SIZE + 1}: ${recipientError.message}`,
          );
        }
      }

      setProgress(100);
      return broadcast.id;
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, scheduleBroadcast, isProcessing, progress };
}
