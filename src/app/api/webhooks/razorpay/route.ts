import { NextRequest, NextResponse } from 'next/server';
import { invoiceFigures } from '@/lib/billing/gst';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  getRazorpayCredentials,
  verifyRazorpayWebhookSignature,
} from '@/lib/billing/razorpay';
import {
  processIncomingWebhook,
  findSmartPhone,
  findSmartName,
  flattenPayload,
} from '@/lib/webhooks/incoming-trigger';
import { executeAutomation } from '@/lib/automations/engine';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';

function getAdminSupabase() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

const RECENT_RZP_KEYS = new Map<string, number>();

export async function POST(req: NextRequest) {
  const signature = req.headers.get('x-razorpay-signature');

  if (!signature) {
    return NextResponse.json({ error: 'Missing webhook signature' }, { status: 400 });
  }

  const rawBody = await req.text();
  const { webhookSecret } = await getRazorpayCredentials();
  const adminSupabase = getAdminSupabase();

  // Two kinds of senders share this endpoint:
  //   - the platform's own Razorpay account (signed with the global
  //     webhook secret) — the only one allowed to change plans/invoices;
  //   - a tenant's Razorpay account (signed with one of that tenant's
  //     webhook bot secrets) — only allowed to drive that tenant's bots.
  // Anything that matches neither is rejected; there is no unsigned path.
  let platformVerified = false;
  let signerAccountId: string | null = null;

  if (webhookSecret && verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret)) {
    platformVerified = true;
  } else {
    const { data: triggers } = await adminSupabase
      .from('webhook_triggers')
      .select('secret_key, account_id')
      .eq('is_active', true);
    for (const t of triggers || []) {
      if (t.secret_key && verifyRazorpayWebhookSignature(rawBody, signature, t.secret_key)) {
        signerAccountId = t.account_id;
        break;
      }
    }
  }

  if (!platformVerified && !signerAccountId) {
    console.error('[Razorpay Webhook] Invalid signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  // Tenant-signed events are pinned to the signing tenant regardless of
  // what the payload's notes claim.
  const resolveAccountId = (notes: Record<string, any>): string | undefined =>
    platformVerified ? notes.accountId || notes.account_id : signerAccountId ?? undefined;

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch (err) {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const eventType = event.event;
  const payload = event.payload || {};

  console.log(`[Razorpay Webhook] Processing event: ${eventType}`);

  // Handle payment captured or order paid
  if (eventType === 'payment.captured' || eventType === 'order.paid') {
    const payment = payload.payment?.entity;
    const notes = payment?.notes || {};
    const accountId = resolveAccountId(notes);
    const planId = notes.planId || notes.plan_id;
    const billingCycle = notes.billingCycle || notes.billing_cycle || 'monthly';

    // 1. Internal CRM subscription billing update (if applicable)
    if (platformVerified && accountId && planId) {
      const periodEnd = new Date();
      periodEnd.setDate(periodEnd.getDate() + (billingCycle === 'yearly' ? 365 : 30));

      await adminSupabase
        .from('accounts')
        .update({
          plan_id: planId,
          subscription_status: 'active',
          current_period_end: periodEnd.toISOString(),
          is_suspended: false,
        })
        .eq('id', accountId);

      // verify-payment usually records this invoice first — don't add a
      // second one for the same payment.
      const { data: existingInvoice } = await adminSupabase
        .from('invoices')
        .select('id')
        .eq('gateway_payment_id', payment.id)
        .limit(1)
        .maybeSingle();
      if (!existingInvoice) {
        const figures = invoiceFigures(
          (payment.amount || 0) / 100,
          notes.taxableAmount ? Number(notes.taxableAmount) : null,
          notes.gstAmount ? Number(notes.gstAmount) : null,
        );
        await adminSupabase.from('invoices').insert({
          account_id: accountId,
          amount: figures.total,
          currency: payment.currency || 'INR',
          status: 'paid',
          gateway_payment_id: payment.id,
          gateway_invoice_id: payment.order_id,
          taxable_amount: figures.taxable,
          gst_rate: figures.rate,
          gst_amount: figures.gst,
          business_name: notes.businessName || null,
          gst_number: notes.gstNumber || null,
          billing_address: notes.billingAddress || null,
          billing_state: notes.billingState || null,
        });
      }
    }

    // 2. Dispatch to customer-facing WhatsApp Webhook Bots and Automations
    try {
      const recipientPhone = findSmartPhone(event);
      const recipientName = findSmartName(event);
      const paymentId = payment?.id;

      console.log(`[Razorpay Webhook] Payment captured details: phone=${recipientPhone}, name=${recipientName}, paymentId=${paymentId}`);

      if (recipientPhone) {
        // Query active webhook triggers
        let triggerQuery = adminSupabase
          .from('webhook_triggers')
          .select('*')
          .eq('is_active', true);

        if (accountId) {
          triggerQuery = triggerQuery.eq('account_id', accountId);
        }

        const { data: triggers } = await triggerQuery;

        if (triggers && triggers.length > 0) {
          const matchedTriggers = triggers.filter((t) => {
            const nameLower = (t.name || '').toLowerCase();
            const tmplLower = (t.template_name || '').toLowerCase();
            const isFail = nameLower.includes('fail') || tmplLower.includes('fail');
            if (isFail) return false;
            return (
              nameLower.includes('payment') ||
              nameLower.includes('paid') ||
              nameLower.includes('comp') ||
              nameLower.includes('succ') ||
              tmplLower.includes('payment') ||
              tmplLower.includes('paid') ||
              tmplLower.includes('succ')
            );
          });

          for (const trigger of matchedTriggers) {
            try {
              // Deduplicate if this exact payment ID was already triggered in the last 5 minutes
              if (paymentId) {
                const { data: existingLogs } = await adminSupabase
                  .from('webhook_trigger_logs')
                  .select('id, request_payload')
                  .eq('trigger_id', trigger.id)
                  .eq('status', 'success')
                  .gte('created_at', new Date(Date.now() - 5 * 60 * 1000).toISOString())
                  .limit(5);

                const alreadyProcessed = existingLogs?.some((log: any) =>
                  JSON.stringify(log.request_payload || {}).includes(paymentId)
                );
                if (alreadyProcessed) {
                  console.log(`[Razorpay Webhook] Trigger ${trigger.name} already processed payment ${paymentId}, skipping duplicate`);
                  continue;
                }
              }

              console.log(`[Razorpay Webhook] Dispatching to webhook bot "${trigger.name}" (${trigger.id}) for ${recipientPhone}`);
              const res = await processIncomingWebhook(
                adminSupabase,
                trigger.id,
                event,
                trigger.secret_key,
                {
                  isTest: false,
                  overrideRecipientPhone: recipientPhone,
                  overrideRecipientName: recipientName || undefined,
                }
              );
              console.log(`[Razorpay Webhook] Webhook bot dispatched successfully: ${res.whatsappMessageId}`);
            } catch (triggerErr: any) {
              console.error(`[Razorpay Webhook] Error triggering bot ${trigger.id}:`, triggerErr.message || triggerErr);
            }
          }
        }

        // Query active workflow automations
        let automationQuery = adminSupabase
          .from('automations')
          .select('*')
          .eq('is_active', true)
          .eq('trigger_type', 'incoming_webhook');

        if (accountId) {
          automationQuery = automationQuery.eq('account_id', accountId);
        }

        const { data: automations } = await automationQuery;

        if (automations && automations.length > 0) {
          const matchedAutomations = automations.filter((a) => {
            const nameLower = (a.name || '').toLowerCase();
            const isFail = nameLower.includes('fail');
            if (isFail) return false;
            return (
              nameLower.includes('payment') ||
              nameLower.includes('paid') ||
              nameLower.includes('succ') ||
              nameLower.includes('comp')
            );
          });

          for (const auto of matchedAutomations) {
            try {
              if (payment?.id) {
                const autoKey = `${auto.id}:${payment.id}`;
                const now = Date.now();
                if (RECENT_RZP_KEYS.has(autoKey)) {
                  console.log(`[Razorpay Webhook] Automation "${auto.name}" already processed payment ${payment.id} (in-memory), skipping duplicate.`);
                  continue;
                }
                RECENT_RZP_KEYS.set(autoKey, now);

                // Check automation_logs in last 24h
                const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
                const { data: existingLogs } = await adminSupabase
                  .from('automation_logs')
                  .select('id')
                  .eq('automation_id', auto.id)
                  .gte('created_at', oneDayAgo)
                  .limit(10);

                // Also check webhook_trigger_logs
                const { data: existingWbLogs } = await adminSupabase
                  .from('webhook_trigger_logs')
                  .select('id, request_payload')
                  .eq('trigger_id', auto.id)
                  .gte('created_at', oneDayAgo)
                  .limit(20);

                const alreadyInWbLogs = existingWbLogs?.some((l: any) =>
                  JSON.stringify(l.request_payload || {}).includes(payment.id)
                );

                if (alreadyInWbLogs) {
                  console.log(`[Razorpay Webhook] Automation "${auto.name}" already processed payment ${payment.id} (db log), skipping duplicate.`);
                  continue;
                }
              }

              const resolved = await resolveConversationByPhone(
                adminSupabase,
                auto.account_id,
                recipientPhone,
                // No name → pass none, so a saved real name is never replaced.
                recipientName || null
              );

              const flatEvent = flattenPayload(event);
              const formattedAmount = payment?.amount ? (payment.amount / 100).toFixed(2) : undefined;
              const enrichedVars: Record<string, unknown> = {
                ...(event as Record<string, unknown>),
                ...flatEvent,
                phone: recipientPhone,
                name: recipientName,
                payment_id: payment?.id,
                amount: formattedAmount,
                currency: payment?.currency || 'INR',
                'webhook.name': recipientName,
                'webhook.phone': recipientPhone,
                'webhook.amount': formattedAmount,
                'webhook.payment.id': payment?.id,
                'webhook.payment_id': payment?.id,
              };
              for (const [k, v] of Object.entries(flatEvent)) {
                if (enrichedVars[`webhook.${k}`] === undefined) {
                  enrichedVars[`webhook.${k}`] = v;
                }
              }

              console.log(`[Razorpay Webhook] Executing automation "${auto.name}" (${auto.id}) for conversation ${resolved.conversationId}`);
              await executeAutomation(auto as any, {
                accountId: auto.account_id,
                triggerType: 'incoming_webhook',
                contactId: resolved.contactId,
                context: {
                  conversation_id: resolved.conversationId,
                  webhook_payload: event,
                  flattened_webhook: flatEvent,
                  vars: enrichedVars,
                },
              });
              console.log(`[Razorpay Webhook] Automation "${auto.name}" completed successfully`);
            } catch (autoErr: any) {
              console.error(`[Razorpay Webhook] Error executing automation ${auto.id}:`, autoErr.message || autoErr);
            }
          }
        }
      } else {
        console.warn('[Razorpay Webhook] No customer phone found in payment event. Checked payment.entity.contact, notes, card.');
      }
    } catch (dispatchErr: any) {
      console.error('[Razorpay Webhook] Error in payment dispatching:', dispatchErr);
    }
  } else if (eventType === 'payment.failed') {
    const payment = payload.payment?.entity;
    const notes = payment?.notes || {};
    const accountId = resolveAccountId(notes);

    if (platformVerified && accountId) {
      await adminSupabase.from('invoices').insert({
        account_id: accountId,
        amount: (payment.amount || 0) / 100,
        currency: payment.currency || 'INR',
        status: 'failed',
        gateway_payment_id: payment.id,
        gateway_invoice_id: payment.order_id,
      });
    }

    // Dispatch to customer-facing WhatsApp Webhook Bots and Automations for failed payment
    try {
      const recipientPhone = findSmartPhone(event);
      const recipientName = findSmartName(event);

      console.log(`[Razorpay Webhook] Payment failed details: phone=${recipientPhone}, name=${recipientName}`);

      if (recipientPhone) {
        let triggerQuery = adminSupabase
          .from('webhook_triggers')
          .select('*')
          .eq('is_active', true);

        if (accountId) {
          triggerQuery = triggerQuery.eq('account_id', accountId);
        }

        const { data: triggers } = await triggerQuery;

        if (triggers && triggers.length > 0) {
          const matchedTriggers = triggers.filter((t) => {
            const nameLower = (t.name || '').toLowerCase();
            const tmplLower = (t.template_name || '').toLowerCase();
            return nameLower.includes('fail') || tmplLower.includes('fail');
          });

          for (const trigger of matchedTriggers) {
            try {
              console.log(`[Razorpay Webhook] Triggering fail bot "${trigger.name}" (${trigger.id}) for ${recipientPhone}`);
              await processIncomingWebhook(
                adminSupabase,
                trigger.id,
                event,
                trigger.secret_key,
                {
                  isTest: false,
                  overrideRecipientPhone: recipientPhone,
                  overrideRecipientName: recipientName || undefined,
                }
              );
            } catch (triggerErr: any) {
              console.error(`[Razorpay Webhook] Failed executing trigger ${trigger.id}:`, triggerErr.message || triggerErr);
            }
          }
        }

        // Query active workflow automations
        let automationQuery = adminSupabase
          .from('automations')
          .select('*')
          .eq('is_active', true)
          .eq('trigger_type', 'incoming_webhook');

        if (accountId) {
          automationQuery = automationQuery.eq('account_id', accountId);
        }

        const { data: automations } = await automationQuery;

        if (automations && automations.length > 0) {
          const matchedAutomations = automations.filter((a) => {
            const nameLower = (a.name || '').toLowerCase();
            return nameLower.includes('fail');
          });

          for (const auto of matchedAutomations) {
            try {
              const resolved = await resolveConversationByPhone(
                adminSupabase,
                auto.account_id,
                recipientPhone,
                // No name → pass none, so a saved real name is never replaced.
                recipientName || null
              );

              const flatFailEvent = flattenPayload(event);
              const enrichedFailVars: Record<string, unknown> = {
                ...(event as Record<string, unknown>),
                ...flatFailEvent,
                phone: recipientPhone,
                name: recipientName,
                payment_id: payment?.id,
                'webhook.name': recipientName,
                'webhook.phone': recipientPhone,
                'webhook.payment.id': payment?.id,
                'webhook.payment_id': payment?.id,
              };
              for (const [k, v] of Object.entries(flatFailEvent)) {
                if (enrichedFailVars[`webhook.${k}`] === undefined) {
                  enrichedFailVars[`webhook.${k}`] = v;
                }
              }

              await executeAutomation(auto as any, {
                accountId: auto.account_id,
                triggerType: 'incoming_webhook',
                contactId: resolved.contactId,
                context: {
                  conversation_id: resolved.conversationId,
                  webhook_payload: event,
                  flattened_webhook: flatFailEvent,
                  vars: enrichedFailVars,
                },
              });
            } catch (autoErr: any) {
              console.error(`[Razorpay Webhook] Failed executing fail automation ${auto.id}:`, autoErr.message || autoErr);
            }
          }
        }
      }
    } catch (dispatchErr: any) {
      console.error('[Razorpay Webhook] Error in payment.failed dispatching:', dispatchErr);
    }
  }

  return NextResponse.json({ received: true });
}
