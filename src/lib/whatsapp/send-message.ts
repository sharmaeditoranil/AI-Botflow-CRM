// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  interactiveHeaderMedia,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { sendWahaText, sendWahaMedia } from '@/lib/waha/client';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { resolveWhatsAppNumber } from '@/lib/whatsapp/numbers';
import type { MessageTemplate } from '@/types';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
} from '@/lib/whatsapp/template-body';
import {
  sendFacebookMessage,
  sendInstagramMessage,
  MetaSocialError,
} from '@/lib/social/meta-social';
import {
  checkWalletBalance,
  deductWalletCredits,
  calculateMessageCost,
  getWalletRates,
} from '@/lib/billing/wallet';
import { withPrioritySend } from '@/lib/whatsapp/priority-lane';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  return withPrioritySend(() =>
    sendMessageToConversationInner(db, accountId, params)
  );
}

async function sendMessageToConversationInner(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
  } = params;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  });

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('*, contact:contacts(*)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = conversation.contact;
  const channel = conversation.channel || 'whatsapp';

  // Handle Facebook Messenger & Instagram DM sends
  if (channel === 'facebook' || channel === 'instagram') {
    const isFb = channel === 'facebook';
    const recipientId = isFb ? contact?.fb_user_id : contact?.ig_user_id;

    if (!recipientId) {
      throw new SendMessageError(
        'bad_request',
        `Contact does not have a ${isFb ? 'Facebook user ID (PSID)' : 'Instagram user ID (IGSID)'}`,
        400
      );
    }

    // Load meta_social_config
    const { data: socialConfig, error: socialConfigError } = await db
      .from('meta_social_config')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle();

    if (socialConfigError || !socialConfig || !socialConfig.facebook_page_access_token) {
      throw new SendMessageError(
        'social_not_configured',
        `${isFb ? 'Facebook Messenger' : 'Instagram'} is not configured. Please connect your Facebook Page in Settings.`,
        400
      );
    }

    const pageAccessToken = decrypt(socialConfig.facebook_page_access_token);

    try {
      const result = isFb
        ? await sendFacebookMessage({
            pageAccessToken,
            recipientId,
            text: contentText,
            mediaUrl,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            mediaType: isMediaKind ? (messageType as any) : undefined,
          })
        : await sendInstagramMessage({
            pageAccessToken,
            recipientId,
            text: contentText,
            mediaUrl,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            mediaType: isMediaKind ? (messageType as any) : undefined,
          });

      // Persist the sent message
      const { data: savedMessage, error: insertError } = await db
        .from('messages')
        .insert({
          conversation_id: conversationId,
          channel: channel,
          sender_type: 'agent',
          content_type: messageType,
          content_text: contentText || (mediaUrl ? `Sent a ${messageType}` : null),
          media_url: mediaUrl || null,
          message_id: result.messageId,
          status: 'sent',
        })
        .select('id')
        .single();

      if (insertError || !savedMessage) {
        throw new SendMessageError(
          'internal_error',
          'Message delivered to Meta but failed to save in database',
          500
        );
      }

      // Update conversation summary
      await db
        .from('conversations')
        .update({
          last_message_text: contentText || (mediaUrl ? `Sent a ${messageType}` : ''),
          last_message_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId);

      return {
        messageId: savedMessage.id,
        whatsappMessageId: result.messageId,
      };
    } catch (err) {
      if (err instanceof MetaSocialError) {
        throw new SendMessageError(err.code, err.message, err.status);
      }
      if (err instanceof SendMessageError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : 'Failed to send message via Meta';
      throw new SendMessageError('meta_api_error', msg, 500);
    }
  }

  // A contact is addressable by phone number OR by business-scoped user
  // ID. Meta withholds the phone number for a customer who has adopted
  // a WhatsApp username, so those contacts carry only a BSUID and are
  // reached through Meta's `recipient` field instead of `to` (issue
  // #519). Phone stays preferred when we have one: only it supports the
  // trunk-prefix variant retry below.
  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  // The WhatsApp number this chat lives on, or the account default when
  // it has none / its number was removed (migration 057).
  const config = await resolveWhatsAppNumber(
    db,
    accountId,
    conversation.whatsapp_config_id,
    '*'
  );

  if (!config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  // Handle WhatsApp Web (WAHA) connected numbers — no 24-hr restriction!
  if (config.waba_id === 'waha') {
    const sessionName = config.phone_number_id;
    let wahaResult: { success: boolean; messageId?: string; error?: string };
    if (isMediaKind && mediaUrl) {
      wahaResult = await sendWahaMedia(sessionName, sendTarget, mediaUrl, messageType, contentText || undefined);
    } else if (messageType === 'interactive' && interactivePayload) {
      const p = interactivePayload;
      const headerMedia = interactiveHeaderMedia(p);
      let formatted = p.header && !headerMedia ? `*${p.header}*\n\n${p.body}` : p.body;
      if (p.kind === 'buttons' && p.buttons.length > 0) {
        formatted += '\n\n' + p.buttons.map((b, idx) => `${idx + 1}. *${b.title}*`).join('\n');
      }
      if (p.footer) {
        formatted += `\n\n_${p.footer}_`;
      }
      // WhatsApp Web has no buttons: the header media goes out with the
      // text (and numbered options) as its caption.
      wahaResult = headerMedia
        ? await sendWahaMedia(sessionName, sendTarget, headerMedia.link, headerMedia.type, formatted)
        : await sendWahaText(sessionName, sendTarget, formatted);
    } else {
      wahaResult = await sendWahaText(sessionName, sendTarget, contentText || '');
    }

    if (!wahaResult.success) {
      throw new SendMessageError(
        'whatsapp_web_error',
        wahaResult.error || 'Failed to send WhatsApp Web message',
        500
      );
    }

    const { data: savedMessage, error: insertError } = await db
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_type: 'agent',
        content_type: messageType,
        content_text: contentText || (mediaUrl ? `Sent a ${messageType}` : null),
        media_url: mediaUrl || null,
        message_id: wahaResult.messageId,
        status: 'sent',
      })
      .select('id')
      .single();

    if (insertError || !savedMessage) {
      throw new SendMessageError(
        'internal_error',
        'Message delivered but failed to save in database',
        500
      );
    }

    await db
      .from('conversations')
      .update({
        last_message_text: contentText || (mediaUrl ? `Sent a ${messageType}` : ''),
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversationId);

    return {
      messageId: savedMessage.id,
      whatsappMessageId: wahaResult.messageId!,
    };
  }

  const accessToken = decrypt(config.access_token);

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.access_token)) {
    void db
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  // Template row — needed for the send-builder's header + button
  // components AND for the body we persist. The lookup tolerates the
  // en / en_US split so a caller that omits the language still resolves
  // a row (see resolveTemplateRow).
  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      templateName,
      templateLanguage,
      config.waba_id
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
  }

  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      const result = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: templateMessageParams ?? undefined,
        params: templateParams || [],
        contextMessageId,
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        kind: messageType as MediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          headerMedia: interactiveHeaderMedia(p),
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: contentText!,
      contextMessageId,
    });
    return result.messageId;
  };

  // Wallet balance check for WhatsApp messages
  let messageCost = 0;
  try {
    const rates = await getWalletRates();
    messageCost = calculateMessageCost(templateRow?.category, rates);
    const walletCheck = await checkWalletBalance(accountId, messageCost);
    if (!walletCheck.allowed) {
      throw new SendMessageError(
        'insufficient_balance',
        `Insufficient wallet balance (₹${walletCheck.balance.toFixed(2)}). Message cost is ₹${messageCost.toFixed(2)}. Please recharge your wallet.`,
        402
      );
    }
  } catch (wErr) {
    if (wErr instanceof SendMessageError) throw wErr;
    console.warn('[send-message] wallet check skipped or non-blocking:', wErr);
  }

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sendTarget;
  try {
    // Variants only make sense for a phone number — a BSUID is opaque
    // and has exactly one correct form, so it gets a single attempt.
    const variants = hasValidPhone ? phoneVariants(sanitizedPhone) : [sendTarget];
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await attempt(variant);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${variant}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  if (hasValidPhone && workingPhone !== sanitizedPhone) {
    console.log(
      `[send-message] Auto-corrected contact phone: ${sanitizedPhone} → ${workingPhone}`
    );
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id);
  }

  // Persist the sent message. Field names MUST match the messages
  // schema (see 001_initial_schema.sql).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : (contentText ?? null);

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;
  const sentNowIso = new Date().toISOString();

  // Persist message and update conversation preview in parallel (1 RTT instead of 2).
  const [msgInsertRes] = await Promise.all([
    db
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_type: 'agent',
        content_type: messageType,
        content_text: persistedText,
        media_url: mediaUrl || null,
        template_name: templateName || null,
        interactive_payload:
          messageType === 'interactive' ? interactivePayload : null,
        message_id: waMessageId,
        status: 'sent',
        reply_to_message_id: replyToMessageId || null,
      })
      .select()
      .single(),
    db
      .from('conversations')
      .update({
        last_message_text: lastMessageText,
        last_message_at: sentNowIso,
        updated_at: sentNowIso,
      })
      .eq('id', conversationId),
  ]);

  const { data: messageRecord, error: msgError } = msgInsertRes;

  if (msgError) {
    console.error('[send-message] error inserting sent message:', msgError);
    throw new SendMessageError(
      'db_error',
      `Message sent to Meta but failed to save to DB: ${msgError.message}`,
      500
    );
  }

  // Deduct credits asynchronously from wallet
  if (messageCost > 0) {
    void deductWalletCredits({
      accountId,
      amount: messageCost,
      referenceType: 'direct_send',
      referenceId: messageRecord.id,
      description: `WhatsApp ${messageType === 'template' ? (templateRow?.category || 'template') : 'service'} message to ${sanitizedPhone || sendTarget}`,
      metadata: {
        messageId: messageRecord.id,
        waMessageId,
        category: templateRow?.category || 'service',
        messageType,
      },
    }).catch((deductErr) => {
      console.warn('[send-message] wallet deduction failed:', deductErr);
    });
  }

  // Pause any active Flow run for this contact — best-effort & non-blocking
  // so OTP / API callers receive HTTP 201 immediately after Meta accepts.
  void (async () => {
    try {
      const { error: pauseErr } = await supabaseAdmin()
        .from('flow_runs')
        .update({
          status: 'paused_by_agent',
          ended_at: new Date().toISOString(),
          end_reason: 'agent_replied',
        })
        .eq('account_id', accountId)
        .eq('contact_id', contact.id)
        .eq('status', 'active');
      if (pauseErr) {
        console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
      }
    } catch (err) {
      console.error(
        '[flows] pause-on-agent-send threw:',
        err instanceof Error ? err.message : err
      );
    }
  })();

  return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
}
