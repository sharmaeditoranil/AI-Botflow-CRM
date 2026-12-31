import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  processIncomingWebhook,
  IncomingWebhookError,
  extractValueByPath,
  safeCompareSecrets,
  findSmartPhone,
  findSmartName,
  findSmartService,
  findSmartCity,
  findSmartMessage,
  findSmartEmail,
  extractLeadSummary,
  isLikelyTestPing,
  flattenPayload,
  detectWebhookFields,
  extractWebhookIdempotencyKey,
  isIgnorableWebhookEvent,
} from '@/lib/webhooks/incoming-trigger';
import { executeAutomation, drainDuePendingExecutions } from '@/lib/automations/engine';
import { startAutomationSweeper } from '@/lib/automations/sweeper';
import { realName } from '@/lib/contacts/real-name';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

// In-memory 24-hour deduplication cache to instantly intercept rapid retries (<1ms)
const RECENT_WEBHOOK_KEYS = new Map<string, number>();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-webhook-secret',
};

/**
 * Universal request body parser for incoming webhooks.
 * Supports n8n, Pabbly, Zapier, Make, Shopify, WooCommerce, Elementor, PHP, and custom forms.
 * Accepts application/json, application/x-www-form-urlencoded, multipart/form-data, raw text, and Arrays.
 */
async function parseIncomingRequestBody(request: Request): Promise<Record<string, unknown>> {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  let rawParsed: unknown = null;

  // 1. JSON
  if (contentType.includes('application/json') || !contentType) {
    try {
      rawParsed = await request.json();
    } catch {}
  }

  // 2. Form-data or x-www-form-urlencoded
  if (
    !rawParsed &&
    (contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data'))
  ) {
    try {
      const formData = await request.formData();
      const obj: Record<string, unknown> = {};
      formData.forEach((value, key) => {
        if (typeof value === 'string') {
          const trimmed = value.trim();
          if (
            (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
            (trimmed.startsWith('[') && trimmed.endsWith(']'))
          ) {
            try {
              obj[key] = JSON.parse(trimmed);
              return;
            } catch {}
          }
          obj[key] = value;
        }
      });
      if (Object.keys(obj).length > 0) rawParsed = obj;
    } catch {}
  }

  // 3. Fallback: text body
  if (!rawParsed) {
    try {
      const text = await request.text();
      const trimmed = (text || '').trim();
      if (trimmed) {
        if (
          (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))
        ) {
          try {
            rawParsed = JSON.parse(trimmed);
          } catch {}
        } else if (trimmed.includes('=')) {
          const params = new URLSearchParams(trimmed);
          const obj: Record<string, unknown> = {};
          params.forEach((value, key) => {
            const vTrim = value.trim();
            if (
              (vTrim.startsWith('{') && vTrim.endsWith('}')) ||
              (vTrim.startsWith('[') && vTrim.endsWith(']'))
            ) {
              try {
                obj[key] = JSON.parse(vTrim);
                return;
              } catch {}
            }
            obj[key] = value;
          });
          if (Object.keys(obj).length > 0) rawParsed = obj;
        }
      }
    } catch {}
  }

  // Handle Array (common n8n pattern: [ { ... } ] or [ { json: { ... } } ])
  if (Array.isArray(rawParsed)) {
    rawParsed = rawParsed[0] || {};
  }

  if (!rawParsed || typeof rawParsed !== 'object') {
    return {};
  }

  const payload = rawParsed as Record<string, unknown>;

  // Unpack platform wrappers:
  // n8n: "json", WooCommerce: "billing", Shopify: "customer", Elementor: "form_fields"
  const wrapperKeys = [
    'json',
    'payload',
    'data',
    'lead',
    'fields',
    'form_fields',
    'body',
    'form_data',
    'customer',
    'billing',
    'item',
  ];

  for (const wrapperKey of wrapperKeys) {
    if (
      payload[wrapperKey] &&
      typeof payload[wrapperKey] === 'object' &&
      !Array.isArray(payload[wrapperKey])
    ) {
      const inner = payload[wrapperKey] as Record<string, unknown>;
      for (const [k, v] of Object.entries(inner)) {
        if (!(k in payload)) {
          payload[k] = v;
        }
      }
    }
  }

  return payload;
}

/**
 * OPTIONS /api/webhooks/incoming/[id]
 * CORS preflight support for browser-based fetch, frontend forms, and API testers.
 */
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

/**
 * Unified execution handler for incoming webhooks.
 * Supports both POST (JSON, Form-data, URL-encoded) and GET (URL Query Parameters).
 */
async function executeIncomingWebhook(
  request: Request,
  id: string,
  payload: Record<string, unknown>,
  method: 'GET' | 'POST'
) {
  const admin = supabaseAdmin();

  // 1. Unpack single wrapper objects like payload, data, lead, fields if present
  for (const wrapperKey of ['payload', 'data', 'lead', 'fields', 'body', 'form_data']) {
    if (
      payload[wrapperKey] &&
      typeof payload[wrapperKey] === 'object' &&
      !Array.isArray(payload[wrapperKey])
    ) {
      const inner = payload[wrapperKey] as Record<string, unknown>;
      for (const [k, v] of Object.entries(inner)) {
        if (!(k in payload)) {
          payload[k] = v;
        }
      }
    }
  }

  // 2. Extract secret key from headers, query string, or body
  const url = new URL(request.url);
  const secretFromHeader = request.headers.get('x-webhook-secret');
  const authHeader = request.headers.get('authorization');
  const bearerSecret = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const secretFromQuery =
    url.searchParams.get('secret') ||
    url.searchParams.get('token') ||
    url.searchParams.get('api_key');
  const secretFromBody =
    payload && typeof payload.secret === 'string'
      ? payload.secret
      : payload && typeof payload.token === 'string'
      ? payload.token
      : null;

  const providedSecret = (
    secretFromHeader ||
    bearerSecret ||
    secretFromQuery ||
    secretFromBody ||
    ''
  ).trim();

  // Merge any query parameters into payload if they aren't already set
  url.searchParams.forEach((value, key) => {
    if (key !== 'secret' && key !== 'token' && key !== 'api_key' && !(key in payload)) {
      payload[key] = value;
    }
  });

  console.log(`[Webhook ${method}] id:`, id, '| payload keys:', Object.keys(payload));

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const rl = checkRateLimit(`webhook:${id}:${ip}`, RATE_LIMITS.incomingWebhook);
  if (!rl.success) {
    return NextResponse.json(
      {
        error: 'Too many requests received for this webhook. Please reduce request frequency.',
        code: 'rate_limited',
      },
      { status: 429, headers: CORS_HEADERS }
    );
  }

  try {
    const { data: triggerCheck } = await admin
      .from('webhook_triggers')
      .select('id')
      .eq('id', id)
      .maybeSingle();

    if (triggerCheck) {
      console.log(`[Webhook ${method}] Found webhook_trigger, processing via processIncomingWebhook`);
      const result = await processIncomingWebhook(admin, id, payload, providedSecret);
      return NextResponse.json(
        {
          success: true,
          message: 'WhatsApp template message triggered successfully.',
          data: result,
        },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // Check automations table
    const { data: automation } = await admin
      .from('automations')
      .select('*')
      .eq('id', id)
      .eq('trigger_type', 'incoming_webhook')
      .maybeSingle();

    if (!automation) {
      console.warn(`[Webhook ${method}] No automation found with id:`, id);
      return NextResponse.json(
        {
          error: 'Webhook trigger or automation not found.',
          code: 'not_found',
        },
        { status: 404, headers: CORS_HEADERS }
      );
    }

    console.log(`[Webhook ${method}] Found automation:`, automation.id, '| is_active:', automation.is_active);

    if (!automation.is_active) {
      console.warn(`[Webhook ${method}] Automation is inactive, skipping execution`);
      return NextResponse.json(
        {
          error: 'Automation workflow is inactive/paused. Please enable it in the Automations dashboard.',
          code: 'inactive',
        },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const cfg = (automation.trigger_config || {}) as Record<string, any>;

    // Universal payload flattening and field detection for all incoming webhooks
    const flattened = flattenPayload(payload);
    const detectedKeys = detectWebhookFields(payload);

    // Save detected fields and sample payload to trigger_config so frontend builder displays them
    const existingDetected = Array.isArray(cfg.detected_fields) ? cfg.detected_fields : [];
    const mergedDetected = Array.from(new Set([...detectedKeys, ...existingDetected]));

    const sampleWithAliases: Record<string, unknown> = { ...flattened };
    const sAmount = extractValueByPath(payload, 'amount');
    const sOrder = extractValueByPath(payload, 'order.id');
    const sPay = extractValueByPath(payload, 'payment.id');
    const sCourse = extractValueByPath(payload, 'course') || extractValueByPath(payload, 'title') || extractValueByPath(payload, 'notes.title') || extractValueByPath(payload, 'description');
    const sDate = extractValueByPath(payload, 'date');
    if (sAmount) sampleWithAliases.amount = sAmount;
    if (sOrder) sampleWithAliases['order.id'] = sOrder;
    if (sPay) sampleWithAliases['payment.id'] = sPay;
    if (sCourse) sampleWithAliases.course = sCourse;
    if (sDate) sampleWithAliases.date = sDate;

    if (mergedDetected.length > existingDetected.length || !cfg.sample_payload) {
      void Promise.resolve(
        admin
          .from('automations')
          .update({
            trigger_config: {
              ...cfg,
              detected_fields: mergedDetected,
              sample_payload: sampleWithAliases,
            },
            updated_at: new Date().toISOString(),
          })
          .eq('id', automation.id)
      ).catch((err: any) =>
        console.warn(`[Webhook ${method}] Error updating detected_fields:`, err?.message || err)
      );
    }

    // If a secret is provided, verify it. Or if require_secret is explicitly enabled, require it.
    // Otherwise allow requests without secret since the unique automation ID is private and unique.
    if (providedSecret || cfg.require_secret) {
      if (!cfg.secret || !safeCompareSecrets(providedSecret, cfg.secret)) {
        console.warn(`[Webhook ${method}] Secret mismatch for automation:`, id);
        return NextResponse.json(
          {
            error: 'Invalid or missing webhook secret key.',
            code: 'unauthorized',
          },
          { status: 401, headers: CORS_HEADERS }
        );
      }
    }

    const phonePath = cfg.phone_path || 'phone';
    const rawPhone = findSmartPhone(payload, phonePath);
    console.log(`[Webhook ${method}] phonePath:`, phonePath, '| rawPhone found:', rawPhone);

    const isTest = isLikelyTestPing(payload) || rawPhone === '+919999999999';

    if (isTest) {
      console.log(`[Webhook ${method}] Test ping detected, returning ping_ok`);
      return NextResponse.json(
        {
          success: true,
          status: 'ping_ok',
          message: 'Automation webhook test received successfully. Ready to receive leads.',
          data: { automation_id: automation.id, detected_fields: mergedDetected },
        },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    if (!rawPhone) {

      console.warn(`[Webhook ${method}] Phone not found in payload. phonePath:`, phonePath, '| payload:', JSON.stringify(payload).slice(0, 300));
      return NextResponse.json(
        {
          error: `Recipient phone number could not be found. Please include a phone field named "${phonePath}" (e.g. ${phonePath}: "919876543210").`,
          code: 'missing_phone',
          debug: { expected_phone_field: phonePath, received_fields: Object.keys(payload) },
        },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    // Only a name path the user actually set is "configured"; without one,
    // findSmartName picks the best field itself (for Razorpay: the name
    // typed on the payment form before the card-holder name).
    const foundName = findSmartName(payload, cfg.name_path || null);
    const contactName = foundName || 'Webhook Lead';
    console.log(`[Webhook ${method}] contactName:`, contactName, '| phone:', rawPhone);

    // -------------------------------------------------------------
    // STRICT IDEMPOTENCY & DEDUPLICATION GUARD
    // Prevents Razorpay timeout retries or multiple event webhooks (payment.authorized,
    // payment.captured, order.paid) from triggering the automation multiple times
    // and sending 4-5 duplicate WhatsApp messages to the customer.
    // -------------------------------------------------------------
    // 0. Ignore failure / cancelled events unless the automation itself targets failed/cancelled events
    if (isIgnorableWebhookEvent(payload, automation)) {
      console.log(`[Webhook ${method}] Ignored failure/non-actionable event for automation: ${automation.id} (${automation.name})`);
      return NextResponse.json(
        {
          success: true,
          message: 'Ignored failure/non-actionable webhook event.',
          ignored: true,
        },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    const { key: idempotencyKey, identifier, type: keyType } = extractWebhookIdempotencyKey(payload, request.headers);
    const scopedKey = `${automation.id}:${idempotencyKey}`;
    const now = Date.now();

    // 1. In-memory check (instant cache hit in <1ms)
    // Clean old entries if Map exceeds 2000 items
    if (RECENT_WEBHOOK_KEYS.size > 2000) {
      for (const [k, ts] of RECENT_WEBHOOK_KEYS.entries()) {
        if (now - ts > 24 * 60 * 60 * 1000) RECENT_WEBHOOK_KEYS.delete(k);
      }
    }

    if (RECENT_WEBHOOK_KEYS.has(scopedKey)) {
      console.log(`[Webhook ${method}] Duplicate event intercepted (in-memory lock): ${scopedKey}. Skipping duplicate.`);
      return NextResponse.json(
        {
          success: true,
          message: 'Duplicate webhook event already processed (in-memory lock matched).',
          duplicate: true,
          idempotency_key: idempotencyKey,
        },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // 2. Database check in webhook_trigger_logs (24-hour persistence across container restarts / workers)
    const oneDayAgoIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const { data: recentLogs } = await admin
      .from('webhook_trigger_logs')
      .select('id, mapped_variables, request_payload, created_at')
      .eq('trigger_id', automation.id)
      .gte('created_at', oneDayAgoIso)
      .order('created_at', { ascending: false })
      .limit(35);

    const isDuplicate = recentLogs?.some((l: any) => {
      const mapped = (l.mapped_variables || {}) as Record<string, unknown>;
      if (mapped.idempotency_key && mapped.idempotency_key === idempotencyKey) return true;
      if (keyType === 'payment' && identifier && JSON.stringify(l.request_payload || {}).includes(identifier)) return true;
      if (keyType === 'order' && identifier && JSON.stringify(l.request_payload || {}).includes(identifier)) return true;
      return false;
    });

    if (isDuplicate) {
      RECENT_WEBHOOK_KEYS.set(scopedKey, now);
      console.log(`[Webhook ${method}] Duplicate event intercepted (database log): ${scopedKey}. Skipping duplicate.`);
      return NextResponse.json(
        {
          success: true,
          message: 'Duplicate webhook event already processed (database lock matched).',
          duplicate: true,
          idempotency_key: idempotencyKey,
        },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // 3. IMMEDIATELY ACQUIRE LOCK BEFORE ANY OTHER OPERATION
    // This stops any concurrent retry from proceeding even if it arrives 1 millisecond later
    RECENT_WEBHOOK_KEYS.set(scopedKey, now);
    let lockLogId: string | null = null;
    try {
      const { data: lockRow } = await admin
        .from('webhook_trigger_logs')
        .insert({
          trigger_id: automation.id,
          account_id: automation.account_id,
          status: 'processing',
          http_status: 200,
          recipient_phone: String(rawPhone),
          recipient_name: contactName,
          request_payload: typeof payload === 'object' && payload !== null ? payload : {},
          mapped_variables: {
            idempotency_key: idempotencyKey,
            identifier,
            key_type: keyType,
            event: (payload as any).event || null,
          },
        })
        .select('id')
        .maybeSingle();
      lockLogId = lockRow?.id || null;
    } catch (logErr) {
      console.warn(`[Webhook ${method}] Notice on acquiring idempotency lock:`, logErr);
    }

    // Resolve or create contact and conversation
    let resolved;
    try {
      resolved = await resolveConversationByPhone(
        admin,
        automation.account_id,
        String(rawPhone),
        // No name found → pass none, so an existing contact's real name is
        // never overwritten with a placeholder (new contacts get the phone).
        foundName || null
      );
    } catch (e: any) {
      console.error(`[Webhook ${method}] resolveConversationByPhone failed:`, e.message);
      if (lockLogId) {
        await admin.from('webhook_trigger_logs').delete().eq('id', lockLogId);
      }
      RECENT_WEBHOOK_KEYS.delete(scopedKey);
      return NextResponse.json(
        {
          error: e.message || 'Failed to resolve contact with provided phone number.',
          code: 'phone_error',
        },
        { status: e.status || 400, headers: CORS_HEADERS }
      );
    }

    console.log(`[Webhook ${method}] Resolved contact:`, resolved.contactId, '| conversation:', resolved.conversationId);

    // Extract smart lead attributes: service, city, extra message, email, extra fields
    const leadSummary = extractLeadSummary(payload);
    const email = findSmartEmail(payload);

    // Update contact metadata (email, AI memory) and record note
    try {
      const contactUpdates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      if (email) {
        contactUpdates.email = email;
      }
      if (leadSummary.service || leadSummary.city || leadSummary.message) {
        const memSnippet = [
          leadSummary.service ? `Interested Service: "${leadSummary.service}"` : null,
          leadSummary.city ? `City/Location: "${leadSummary.city}"` : null,
          leadSummary.message ? `Inquiry: "${leadSummary.message}"` : null,
        ].filter(Boolean).join(' | ');

        if (memSnippet) {
          const { data: existingContact } = await admin
            .from('contacts')
            .select('ai_memory, email')
            .eq('id', resolved.contactId)
            .maybeSingle();

          if (!existingContact?.email && email) {
            contactUpdates.email = email;
          }
          const prevMem = (existingContact?.ai_memory || '').trim();
          contactUpdates.ai_memory = prevMem
            ? `${prevMem}\n[Webhook Lead]: ${memSnippet}`
            : `[Webhook Lead]: ${memSnippet}`;
        }
      }

      if (Object.keys(contactUpdates).length > 1) {
        await admin
          .from('contacts')
          .update(contactUpdates)
          .eq('id', resolved.contactId);
      }

      // Add structured lead note to contact notes
      if (leadSummary.formattedNote) {
        await admin.from('contact_notes').insert({
          contact_id: resolved.contactId,
          user_id: automation.user_id,
          account_id: automation.account_id,
          note_text: `[Webhook Lead Submission]:\n${leadSummary.formattedNote}`,
        });
      }
    } catch (metaErr) {
      console.warn(`[Webhook ${method}] Non-fatal error saving lead context to contact:`, metaErr);
    }

    // Execute automation workflow with enriched lead context
    try {
      const enrichedVars: Record<string, unknown> = {
        ...payload,
        ...flattened,
      };
      for (const [k, v] of Object.entries(flattened)) {
        enrichedVars[`webhook.${k}`] = v;
      }
      // Empty when the payload has no real name: the automation engine then
      // uses the name saved on the contact instead of a placeholder.
      const templateDisplayName = realName(foundName);
      enrichedVars.name = templateDisplayName;
      enrichedVars.phone = String(rawPhone);
      enrichedVars['webhook.name'] = templateDisplayName;
      enrichedVars['webhook.phone'] = String(rawPhone);
      if (email) {
        enrichedVars.email = email;
        enrichedVars['webhook.email'] = email;
      }
      if (leadSummary.service) {
        enrichedVars.service = leadSummary.service;
        enrichedVars['webhook.service'] = leadSummary.service;
      }
      if (leadSummary.city) {
        enrichedVars.city = leadSummary.city;
        enrichedVars['webhook.city'] = leadSummary.city;
      }
      if (leadSummary.message) {
        enrichedVars.message = leadSummary.message;
        enrichedVars.extra_message = leadSummary.message;
        enrichedVars['webhook.message'] = leadSummary.message;
      }
      enrichedVars.lead_summary = leadSummary.formattedNote;

      // Extract high-priority friendly aliases
      const autoAmount = extractValueByPath(payload, 'amount');
      const autoOrderId = extractValueByPath(payload, 'order.id');
      const autoPaymentId = extractValueByPath(payload, 'payment.id');
      const autoCourse =
        extractValueByPath(payload, 'course') ||
        extractValueByPath(payload, 'title') ||
        extractValueByPath(payload, 'notes.title') ||
        extractValueByPath(payload, 'description');
      const autoStudent =
        extractValueByPath(payload, 'student') ||
        extractValueByPath(payload, 'notes.student');
      const autoDate = extractValueByPath(payload, 'date');
      const autoCreatedAt = extractValueByPath(payload, 'created_at');
      const autoErrorDesc =
        extractValueByPath(payload, 'error_description') ||
        extractValueByPath(payload, 'payload.payment.entity.error_description');
      const autoErrorReason =
        extractValueByPath(payload, 'error_reason') ||
        extractValueByPath(payload, 'payload.payment.entity.error_reason');

      if (autoAmount) {
        enrichedVars.amount = autoAmount;
        enrichedVars['webhook.amount'] = autoAmount;
      }
      if (autoOrderId) {
        enrichedVars.order_id = autoOrderId;
        enrichedVars['order.id'] = autoOrderId;
        enrichedVars['webhook.order_id'] = autoOrderId;
        enrichedVars['webhook.order.id'] = autoOrderId;
      }
      if (autoPaymentId) {
        enrichedVars.payment_id = autoPaymentId;
        enrichedVars['payment.id'] = autoPaymentId;
        enrichedVars.transaction_id = autoPaymentId;
        enrichedVars['webhook.payment_id'] = autoPaymentId;
        enrichedVars['webhook.payment.id'] = autoPaymentId;
        enrichedVars['webhook.transaction_id'] = autoPaymentId;
      }
      if (autoCourse) {
        enrichedVars.course = autoCourse;
        enrichedVars.title = autoCourse;
        enrichedVars['webhook.course'] = autoCourse;
        enrichedVars['webhook.title'] = autoCourse;
      }
      if (autoStudent) {
        enrichedVars.student = autoStudent;
        enrichedVars['webhook.student'] = autoStudent;
      }
      if (autoDate) {
        enrichedVars.date = autoDate;
        enrichedVars['webhook.date'] = autoDate;
      }
      if (autoCreatedAt) {
        enrichedVars.created_at = autoCreatedAt;
        enrichedVars['webhook.created_at'] = autoCreatedAt;
      }
      if (autoErrorDesc) {
        enrichedVars.error_description = autoErrorDesc;
        enrichedVars['webhook.error_description'] = autoErrorDesc;
      }
      if (autoErrorReason) {
        enrichedVars.error_reason = autoErrorReason;
        enrichedVars['webhook.error_reason'] = autoErrorReason;
      }

      await executeAutomation(automation as any, {
        accountId: automation.account_id,
        triggerType: 'incoming_webhook',
        contactId: resolved.contactId,
        context: {
          webhook_payload: payload,
          flattened_webhook: flattened,
          vars: enrichedVars,
          message_text: leadSummary.message || leadSummary.formattedNote,
          conversation_id: resolved.conversationId,
        },
      });
      console.log(`[Webhook ${method}] executeAutomation completed for automation:`, automation.id);
      if (lockLogId) {
        try {
          await admin
            .from('webhook_trigger_logs')
            .update({
              status: 'success',
              execution_time_ms: Date.now() - now,
              contact_id: resolved.contactId,
            })
            .eq('id', lockLogId);
        } catch (uErr) {
          console.warn('[Webhook] Error updating lock log to success:', uErr);
        }
      }
      startAutomationSweeper();
      drainDuePendingExecutions().catch((err) =>
        console.error('[Webhook] Opportunistic automation drain error:', err)
      );
    } catch (execErr: any) {
      console.error(`[Webhook ${method}] executeAutomation failed:`, execErr.message || execErr);
      if (lockLogId) {
        try {
          await admin
            .from('webhook_trigger_logs')
            .update({
              status: 'failed',
              execution_time_ms: Date.now() - now,
              error_message: execErr.message || 'Execution error',
            })
            .eq('id', lockLogId);
        } catch (_) {}
      }
      return NextResponse.json(
        {
          error: `Automation executed but failed: ${execErr.message || 'Unknown error'}`,
          code: 'execution_error',
        },
        { status: 500, headers: CORS_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: 'Automation workflow executed successfully via webhook.',
        data: {
          automation_id: automation.id,
          contact_id: resolved.contactId,
          conversation_id: resolved.conversationId,
          phone: String(rawPhone),
        },
      },
      { status: 200, headers: CORS_HEADERS }
    );
  } catch (err) {
    if (err instanceof IncomingWebhookError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
        },
        { status: err.status, headers: CORS_HEADERS }
      );
    }

    const message = err instanceof Error ? err.message : 'Internal server error';
    return NextResponse.json(
      {
        error: message,
        code: 'internal_error',
      },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}

/**
 * GET /api/webhooks/incoming/[id]
 * Supports both:
 * 1. Diagnostic endpoint (when opened in browser with no query params)
 * 2. GET-based webhooks (when parameters like phone/name are passed in query string)
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const url = new URL(request.url);

  // If query parameters contain form fields or lead data, process as webhook event!
  const queryKeys = Array.from(url.searchParams.keys()).filter(
    (k) => !['format', 'pretty'].includes(k.toLowerCase())
  );

  if (queryKeys.length > 0) {
    const payload: Record<string, unknown> = {};
    url.searchParams.forEach((value, key) => {
      payload[key] = value;
    });
    return executeIncomingWebhook(request, id, payload, 'GET');
  }

  // Otherwise, return diagnostic / documentation status
  const admin = supabaseAdmin();

  // Check webhook_triggers table first
  const { data: trigger } = await admin
    .from('webhook_triggers')
    .select('id, name, is_active, template_name, phone_path, created_at')
    .eq('id', id)
    .maybeSingle();

  if (trigger) {
    return NextResponse.json(
      {
        status: 'online',
        type: 'webhook_bot',
        message: 'Webhook trigger is active. Accepts POST (JSON, Form-data) or GET (Query parameters).',
        trigger: {
          id: trigger.id,
          name: trigger.name,
          is_active: trigger.is_active,
          template_name: trigger.template_name,
          expected_phone_path: trigger.phone_path,
        },
        accepted_formats: [
          'GET query parameters (?phone=...&name=...)',
          'application/json',
          'application/x-www-form-urlencoded',
          'multipart/form-data',
        ],
        authentication: {
          note: 'Secret key is optional when using the unique bot URL.',
          methods: [
            'Header: x-webhook-secret: <secret_key>',
            'Header: Authorization: Bearer <secret_key>',
            'Query param: ?secret=<secret_key>',
          ],
        },
      },
      { headers: CORS_HEADERS }
    );
  }

  // Check automations table
  const { data: automation } = await admin
    .from('automations')
    .select('id, name, is_active, trigger_type, trigger_config, created_at')
    .eq('id', id)
    .maybeSingle();

  if (automation && automation.trigger_type === 'incoming_webhook') {
    const cfg = (automation.trigger_config || {}) as Record<string, any>;
    return NextResponse.json(
      {
        status: 'online',
        type: 'workflow_automation',
        message: 'Automation webhook is active. Accepts POST (JSON, Form-data) or GET (Query parameters).',
        automation: {
          id: automation.id,
          name: automation.name,
          is_active: automation.is_active,
          expected_phone_path: cfg.phone_path || 'phone',
        },
        accepted_formats: [
          'GET query parameters (?phone=...&name=...)',
          'application/json',
          'application/x-www-form-urlencoded',
          'multipart/form-data',
        ],
        authentication: {
          methods: [
            'Header: x-webhook-secret: <secret_key>',
            'Header: Authorization: Bearer <secret_key>',
            'Query param: ?secret=<secret_key>',
          ],
        },
      },
      { headers: CORS_HEADERS }
    );
  }

  return NextResponse.json(
    { error: 'Webhook trigger not found' },
    { status: 404, headers: CORS_HEADERS }
  );
}

/**
 * POST /api/webhooks/incoming/[id]
 * Public webhook endpoint for receiving external events and sending WhatsApp templates.
 * Accepts JSON, Form URL-encoded, or Multipart data from any website or backend.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const payload = await parseIncomingRequestBody(request);
  return executeIncomingWebhook(request, id, payload, 'POST');
}

