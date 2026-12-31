import type {
  Automation,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  InteractiveReplyTriggerConfig,
  TagTriggerConfig,
  SendMessageStepConfig,
  SendButtonsStepConfig,
  SendListStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  CreateDealStepConfig,
  AssignConversationStepConfig,
} from '@/types'
import { supabaseAdmin } from './admin-client'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { MAX_TAG_CHAIN_DEPTH, getTagChainDepth } from '@/lib/contacts/tag-chain'
import { engineSendText, engineSendTemplate, engineSendInteractive } from './meta-send'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { extractVariableIndices } from '@/lib/whatsapp/template-validators'
import { executeUniversalOutboundWebhook } from './outbound-webhook'
import {
  findAndMergeOrCreateDeal,
  parseDealLeadDetails,
} from '@/lib/pipelines/deal-merger'
import { ensureDefaultPipelineForAccount } from '@/lib/pipelines/default-pipeline'
import { NO_NAME_FALLBACK, pickRealName, realName } from '@/lib/contacts/real-name'
import { getDefaultWhatsAppNumber } from '@/lib/whatsapp/numbers'
import { findOrCreateNumberConversation } from '@/lib/conversations/number-conversation'
import {
  findSmartName,
  findSmartService,
  findSmartCity,
  findSmartMessage,
  findSmartEmail,
  extractLeadSummary,
  extractValueByPath,
} from '@/lib/webhooks/incoming-trigger'

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  /** Raw message text, for keyword_match + message_content conditions. */
  message_text?: string
  /** Conversation the event belongs to, if any. */
  conversation_id?: string
  /** Arbitrary variables accumulated during execution. */
  vars?: Record<string, unknown>
  /** The tag id that was added, for tag_added trigger. */
  tag_id?: string
  /** Agent the conversation was assigned to, for conversation_assigned. */
  agent_id?: string
  /** Button / list-row id the customer tapped, for interactive_reply. */
  interactive_reply_id?: string
  /** Incoming raw webhook payload, if fired by incoming_webhook. */
  webhook_payload?: unknown
  /** Flattened key-value paths of the incoming webhook. */
  flattened_webhook?: Record<string, unknown>
}

export interface DispatchInput {
  /** Account-level tenancy key. Drives the lookup of which active
   *  automations to fire — `automations.account_id` is the tenant
   *  isolation after migration 017. Replaces the previous `userId`
   *  field; the per-automation user_id is read off each row when
   *  needed (sender identity for outbound messages, log audit). */
  accountId: string
  triggerType: AutomationTriggerType
  contactId?: string | null
  context?: AutomationContext
}

/**
 * Fire all active automations matching the given trigger for an
 * account.
 *
 * Must never throw — callers use fire-and-forget from the webhook.
 * All errors are caught and logged; per-automation failures are
 * recorded into automation_logs with status='failed'.
 */
export async function runAutomationsForTrigger(input: DispatchInput): Promise<void> {
  try {
    const db = supabaseAdmin()

    // Tenant isolation. `contactId` can be caller-supplied (the manual
    // POST /api/automations/engine entrypoint reads it straight from the
    // request body), and every step below runs through the service-role
    // client, which bypasses RLS. So before any step can touch the
    // contact, verify it actually belongs to this account. A foreign or
    // forged id is refused silently — callers are fire-and-forget, and a
    // distinct error would leak whether a given contact UUID exists.
    if (input.contactId) {
      const { data: owned, error: ownErr } = await db
        .from('contacts')
        .select('id')
        .eq('id', input.contactId)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (ownErr) {
        console.error('[automations] contact ownership check failed:', ownErr)
        return
      }
      if (!owned) {
        console.warn('[automations] contact not in account, refusing dispatch', input.contactId)
        return
      }
    }

    const { data: automations, error } = await db
      .from('automations')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('trigger_type', input.triggerType)
      .eq('is_active', true)

    if (error) {
      console.error('[automations] fetch failed:', error)
      return
    }
    if (!automations || automations.length === 0) return

    for (const automation of automations as Automation[]) {
      if (!triggerMatches(automation, input.context)) continue
      try {
        await executeAutomation(automation, input)
      } catch (err) {
        console.error('[automations] execute failed:', automation.id, err)
      }
    }
  } catch (err) {
    console.error('[automations] dispatch failed:', err)
  }
}

/**
 * Resume a run that was parked at a wait step. Called from the cron
 * endpoint after it grabs a due `automation_pending_executions` row.
 */
export async function resumePendingExecution(pending: {
  id: string
  automation_id: string
  /** Audit-only; the automation row carries account_id for tenancy. */
  user_id: string
  /** Account-scoped lookups read from the automation row, so this
   *  field is just here to mirror the row shape and keep the cron's
   *  pass-through self-documenting. */
  account_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  context: AutomationContext
}): Promise<void> {
  const db = supabaseAdmin()
  const { data: automation, error } = await db
    .from('automations')
    .select('*')
    .eq('id', pending.automation_id)
    .single()

  if (error || !automation) {
    console.error('[automations] resume: missing automation', pending.automation_id, error)
    await markPending(pending.id, 'failed')
    return
  }

  try {
    await executeStepsFrom({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: pending.context ?? {},
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    })
    await markPending(pending.id, 'done')
  } catch (err) {
    console.error('[automations] resume failed:', err)
    await markPending(pending.id, 'failed')
  }
}

// ------------------------------------------------------------
// Internal execution
// ------------------------------------------------------------

export async function executeAutomation(automation: Automation, input: DispatchInput) {
  const db = supabaseAdmin()

  const { data: log, error: logErr } = await db
    .from('automation_logs')
    .insert({
      automation_id: automation.id,
      // Tenancy: matches automation.account_id (NOT NULL post-017).
      account_id: automation.account_id,
      // Audit: keeps the historical "author of this automation"
      // pointer so logs still attribute to the right user even
      // after teammates join the account.
      user_id: automation.user_id,
      contact_id: input.contactId ?? null,
      trigger_event: input.triggerType,
      steps_executed: [],
      // Seeded pessimistically. The row is written BEFORE any step runs,
      // and every terminal path below overwrites it (`appendResults` at
      // the outermost scope, or `finalizeLog`). Seeding 'success' meant a
      // run that died mid-flight — the process frozen, the pod recycled —
      // left a permanent `status: 'success'` with `steps_executed: []`,
      // indistinguishable from an automation that genuinely had nothing
      // to do. 'failed' inverts that: the status only becomes success if
      // execution actually reached the end. See issue #409.
      status: 'failed',
    })
    .select()
    .single()

  if (logErr || !log) {
    console.error('[automations] cannot create log:', logErr)
    return
  }

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: input.context ?? {},
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
  })

  // Atomic counter update via the SQL function from migration 007.
  // Doing this with a client-side read-modify-write raced when the
  // same automation fired for two contacts simultaneously — both
  // would read N and both write N+1, losing one count permanently.
  const { error: rpcErr } = await db.rpc('increment_automation_execution_count', {
    p_automation_id: automation.id,
  })
  if (rpcErr) {
    console.error('[automations] increment counter failed:', rpcErr)
  }
}

interface ExecuteArgs {
  automation: Automation
  contactId: string | null
  context: AutomationContext
  parentStepId: string | null
  branch: 'yes' | 'no' | null
  startPosition: number
  logId: string | null
  triggerEvent: string
}

async function executeStepsFrom(args: ExecuteArgs): Promise<void> {
  const db = supabaseAdmin()

  const baseQuery = db
    .from('automation_steps')
    .select('*')
    .eq('automation_id', args.automation.id)
    .gte('position', args.startPosition)
    .order('position', { ascending: true })

  const scoped =
    args.parentStepId === null
      ? baseQuery.is('parent_step_id', null)
      : baseQuery.eq('parent_step_id', args.parentStepId).eq('branch', args.branch ?? 'yes')

  const { data: steps, error: stepsErr } = await scoped

  if (stepsErr) {
    await finalizeLog(args.logId, 'failed', stepsErr.message)
    return
  }
  if (!steps || steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await finalizeLog(args.logId, 'success', null)
    }
    return
  }

  const results: AutomationLogStepResult[] = []
  let status: 'success' | 'partial' | 'failed' = 'success'
  let errorMessage: string | null = null

  for (const step of steps as AutomationStep[]) {
    // `wait` is the suspension point: enqueue and stop processing this
    // scope. The sweeper / cron endpoint or in-memory timer will pick it up later.
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig
      const ms = waitMs(cfg)
      await db.from('automation_pending_executions').insert({
        automation_id: args.automation.id,
        // Tenancy: account_id required NOT NULL post-017.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        contact_id: args.contactId,
        log_id: args.logId,
        parent_step_id: args.parentStepId,
        branch: args.branch,
        next_step_position: step.position + 1,
        context: args.context,
        run_at: new Date(Date.now() + ms).toISOString(),
        status: 'pending',
      })
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail: `waiting ${cfg.amount} ${cfg.unit}`,
      })
      status = 'partial'
      await appendResults(args.logId, results, status, errorMessage)

      // Auto-schedule an in-process wake-up if wait duration is <= 15 minutes
      // so executions don't stall waiting for an external cron ping.
      if (typeof setTimeout !== 'undefined' && ms <= 15 * 60 * 1000) {
        scheduleWaitWakeup(ms)
      }
      return
    }

    try {
      if (step.step_type === 'condition') {
        const cfg = step.step_config as ConditionStepConfig
        const taken = await evaluateCondition(cfg, args)
        results.push({
          step_id: step.id,
          step_type: 'condition',
          status: 'success',
          detail: `branch=${taken ? 'yes' : 'no'}`,
        })
        // Recurse into the chosen branch at position 0 (children use their
        // own ordering within the branch scope).
        await executeStepsFrom({
          ...args,
          parentStepId: step.id,
          branch: taken ? 'yes' : 'no',
          startPosition: 0,
          logId: args.logId,
        })
        continue
      }

      const detail = await runStep(step, args)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: msg,
      })
      status = 'failed'
      errorMessage = msg
      break
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, results, status, errorMessage)
  } else {
    // Nested branch — just append results; parent scope decides final status.
    await appendResults(args.logId, results, null, errorMessage)
  }
}

async function runStep(step: AutomationStep, args: ExecuteArgs): Promise<string> {
  const db = supabaseAdmin()

  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig
      if (!args.contactId) throw new Error('send_message needs a contact')
      const text = interpolate(cfg.text, await withCustomerName(cfg.text, args))
      if (!text.trim()) throw new Error('send_message has empty text')
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        text,
      })
      return `sent via Meta (${whatsapp_message_id})`
    }

    case 'send_buttons':
    case 'send_list': {
      const payload = step.step_config as SendButtonsStepConfig | SendListStepConfig
      if (!args.contactId) throw new Error(`${step.step_type} needs a contact`)
      // Validate against Meta's limits before the network call so a bad
      // payload surfaces as a clear failed-step detail rather than a raw
      // Meta 400 mid-conversation.
      const check = validateInteractivePayload(payload)
      if (!check.ok) throw new Error(check.error)
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendInteractive({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        payload,
      })
      return `interactive sent via Meta (${whatsapp_message_id})`
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig
      if (!args.contactId) throw new Error('send_template needs a contact')
      if (!cfg.template_name) throw new Error('send_template needs template_name')
      const conversationId = await resolveConversationId(args)

      // Fetch contact details for smart variable fallbacks
      let contactName = ''
      let contactPhone = ''
      if (args.contactId) {
        const { data: contactRow } = await db
          .from('contacts')
          .select('name, phone')
          .eq('id', args.contactId)
          .maybeSingle()
        if (contactRow) {
          contactName = contactRow.name || ''
          contactPhone = contactRow.phone || ''
        }
      }

      // Fetch template definition to know expected variables
      let expectedVarCount = 0
      const { data: tmplRow } = await db
        .from('message_templates')
        .select('body_text, header_type, header_media_url')
        .eq('account_id', args.automation.account_id)
        .eq('name', cfg.template_name)
        .maybeSingle()

      if (tmplRow?.body_text) {
        const indices = extractVariableIndices(tmplRow.body_text)
        expectedVarCount = indices.length > 0 ? Math.max(...indices) : 0
      }

      // Build positional parameters in order (1, 2, ..., totalParamsNeeded)
      const varKeys = cfg.variables ? Object.keys(cfg.variables) : []
      const numericKeys = varKeys.map((k) => Number(k)).filter((n) => Number.isFinite(n) && n > 0)
      const maxConfigured = numericKeys.length > 0 ? Math.max(...numericKeys) : 0
      const totalParamsNeeded = Math.max(expectedVarCount, maxConfigured)

      const params: string[] = []
      for (let i = 1; i <= totalParamsNeeded; i++) {
        const rawMapping = cfg.variables?.[String(i)] || ''
        let resolved = resolveVariableValue(rawMapping, args, contactName, contactPhone)
        // If resolved is still empty, provide a smart, context-aware fallback so Meta API never rejects with "missing variable"
        if (!resolved || resolved.trim().length === 0) {
          const mappingLower = (rawMapping || '').toLowerCase()
          if (
            mappingLower.includes('name') ||
            mappingLower.includes('student') ||
            mappingLower.includes('customer') ||
            (i === 1 && !rawMapping)
          ) {
            resolved = customerName(args, contactName) || NO_NAME_FALLBACK
          } else if (mappingLower.includes('phone') || mappingLower.includes('mobile')) {
            resolved = contactPhone || (args.context.vars?.phone as string) || ''
          } else if (
            mappingLower.includes('date') ||
            mappingLower.includes('time') ||
            mappingLower.includes('created')
          ) {
            resolved = new Date().toLocaleDateString('en-IN')
          } else {
            // For amount, course, transaction ID, order ID, etc., NEVER inject customer name!
            // Meta API requires a non-empty string for each variable placeholder.
            resolved = '-'
          }
        }
        params.push(resolved)
      }

      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        templateName: cfg.template_name,
        language: cfg.language,
        params,
        headerMediaUrl: cfg.header_media_url || tmplRow?.header_media_url,
      })
      return `template sent via Meta (${whatsapp_message_id})`
    }

    case 'add_tag': {
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('add_tag needs contact + tag_id')
      const added = await addContactTagIfAbsent(db, {
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagId: cfg.tag_id,
      })
      if (!added) return `tag ${cfg.tag_id} already present`

      const depth = getTagChainDepth(args.context)
      if (depth >= MAX_TAG_CHAIN_DEPTH) {
        console.warn('[automations] tag_added chain depth limit reached', {
          automationId: args.automation.id,
          contactId: args.contactId,
          tagId: cfg.tag_id,
          depth,
        })
        return `tag ${cfg.tag_id} added; tag_added dispatch skipped at depth ${depth}`
      }

      await runAutomationsForTrigger({
        accountId: args.automation.account_id,
        triggerType: 'tag_added',
        contactId: args.contactId,
        context: {
          ...args.context,
          tag_id: cfg.tag_id,
          vars: {
            ...(args.context.vars ?? {}),
            _tag_chain_depth: depth + 1,
          },
        },
      })
      return `tag ${cfg.tag_id} added and tag_added dispatched`
    }

    case 'remove_tag': {
      // See add_tag: tenant scoping relies on the runAutomationsForTrigger
      // ownership guard, since contact_tags carries no account_id.
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('remove_tag needs contact + tag_id')
      await db
        .from('contact_tags')
        .delete()
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.tag_id)
      return `tag ${cfg.tag_id} removed`
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig
      if (!args.contactId) throw new Error('assign_conversation needs a contact')
      let agentId = cfg.agent_id
      if (cfg.mode === 'round_robin') {
        // Pick any member of the account. The existing implementation
        // only ever returned the automation's author; preserving that
        // shape until a real round-robin algorithm replaces it.
        const { data: profiles } = await db
          .from('profiles')
          .select('user_id')
          .eq('account_id', args.automation.account_id)
          .limit(1)
        agentId = profiles?.[0]?.user_id
      }
      if (!agentId) return 'no agent resolved'
      await db
        .from('conversations')
        .update({ assigned_agent_id: agentId })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return `assigned to ${agentId}`
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig
      if (!args.contactId) throw new Error('update_contact_field needs a contact')
      // Resolve workflow variables ({{ vars.* }}, {{ message.text }}) so custom
      // values can be populated dynamically from the triggering context.
      const value = interpolate(cfg.value, args)

      // Custom fields are encoded as `custom:<custom_field_id>`; anything else
      // is a built-in contact column.
      if (cfg.field.startsWith('custom:')) {
        const customFieldId = cfg.field.slice('custom:'.length)
        if (!customFieldId) {
          return `field ${cfg.field} not writable from automations`
        }
        // Defense in depth: the service-role client bypasses RLS, so confirm
        // the field definition belongs to this account before writing.
        const { data: field } = await db
          .from('custom_fields')
          .select('id')
          .eq('id', customFieldId)
          .eq('account_id', args.automation.account_id)
          .maybeSingle()
        if (!field) {
          return `field ${cfg.field} not writable from automations`
        }
        // Upsert on the table's UNIQUE(contact_id, custom_field_id) so repeated
        // runs overwrite rather than duplicate. Tenancy is enforced above and,
        // for the contact side, by the entry-point ownership guard.
        await db
          .from('contact_custom_values')
          .upsert(
            { contact_id: args.contactId, custom_field_id: customFieldId, value },
            { onConflict: 'contact_id,custom_field_id' },
          )
        return `custom field updated`
      }

      const allowed = new Set(['name', 'email', 'company'])
      if (!allowed.has(cfg.field)) {
        return `field ${cfg.field} not writable from automations`
      }
      // Defense in depth: scope the service-role write to the account so
      // a future caller that skips the entry-point ownership guard still
      // cannot write across tenants.
      await db
        .from('contacts')
        .update({ [cfg.field]: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
      return `${cfg.field} updated`
    }

    case 'create_deal': {
      const cfg = step.step_config as CreateDealStepConfig
      let pipelineId = cfg.pipeline_id
      let stageId = cfg.stage_id

      // Check if the configured pipeline and stage exist and belong to this account
      let valid = false
      if (pipelineId && stageId) {
        const { data: p } = await db
          .from('pipelines')
          .select('id')
          .eq('id', pipelineId)
          .eq('account_id', args.automation.account_id)
          .maybeSingle()

        if (p) {
          const { data: s } = await db
            .from('pipeline_stages')
            .select('id')
            .eq('id', stageId)
            .eq('pipeline_id', pipelineId)
            .maybeSingle()

          if (s) valid = true
        }
      }

      // If missing or from another account/template, auto-provision default pipeline & stage!
      if (!valid) {
        const defaultPipe = await ensureDefaultPipelineForAccount(
          db,
          args.automation.account_id,
          args.automation.user_id
        )
        if (defaultPipe) {
          pipelineId = defaultPipe.pipelineId
          stageId = defaultPipe.stageId
        } else {
          throw new Error('create_deal needs pipeline + stage')
        }
      }

      // Match the account's configured default currency rather than
      // the static `deals.currency` DB default — keeps automation-
      // created deals consistent with the one-currency-per-account
      // rule (issue #218). Fall back to USD if the row is somehow
      // missing the value (pre-021 forks).
      const { data: acct } = await db
        .from('accounts')
        .select('default_currency')
        .eq('id', args.automation.account_id)
        .maybeSingle()

      // Fetch contact details (name, phone) for smart title fallback
      const { data: contactRow } = await db
        .from('contacts')
        .select('name, phone')
        .eq('id', args.contactId)
        .maybeSingle()

      const contactName =
        contactRow?.name ||
        contactRow?.phone ||
        (args.context.vars?.name as string) ||
        findSmartName(args.context.vars) ||
        'Customer'

      const service =
        (args.context.vars?.service as string) ||
        findSmartService(args.context.vars) ||
        ''
      const city =
        (args.context.vars?.city as string) ||
        findSmartCity(args.context.vars) ||
        ''

      // Interpolate configured title or generate a clean default title (no mixed strings)
      let title = cfg.title ? interpolate(cfg.title, args).trim() : ''
      if (!title || title.toLowerCase() === 'deal' || title.toLowerCase() === 'new deal') {
        title = contactName || 'Deal'
      } else {
        // If template was written as "{{name}}, {{service}}, {{city}}", extract clean name
        const parsed = parseDealLeadDetails(title, null)
        if (parsed.cleanTitle && parsed.cleanTitle !== title) {
          title = parsed.cleanTitle
        }
      }

      // Build rich structured incoming note containing service, city, message, and form details
      let incomingNote = ''
      if (args.context.vars && typeof args.context.vars === 'object') {
        const leadSummary = extractLeadSummary(args.context.vars)
        if (leadSummary.formattedNote) {
          incomingNote = `[Automation "${args.automation.name}"]: [Lead Form Details]:\n${leadSummary.formattedNote}`
        }
      }

      if (!incomingNote) {
        incomingNote = args.context?.message_text
          ? `[Automation "${args.automation.name}"]: "${args.context.message_text}"`
          : `[Automation "${args.automation.name}"]: Triggered deal update`
      }

      const result = await findAndMergeOrCreateDeal(db, {
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        pipeline_id: pipelineId,
        stage_id: stageId,
        contact_id: args.contactId,
        title: title || 'Deal',
        value: typeof cfg.value === 'number' ? cfg.value : null,
        currency: acct?.default_currency ?? 'INR',
        status: 'open',
        notes: incomingNote,
        conversation_id: args.context?.conversation_id ?? null,
      })

      return result.merged
        ? 'deal merged into existing customer deal'
        : 'deal created'
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig
      if (!cfg.url) throw new Error('send_webhook needs url')

      const result = await executeUniversalOutboundWebhook({
        cfg,
        automation: args.automation,
        contact: args.contactId
          ? {
              id: args.contactId,
              name: (args.context.vars?.name as string) || null,
              phone: (args.context.vars?.phone as string) || null,
              email: (args.context.vars?.email as string) || null,
            }
          : null,
        context: args.context,
        interpolate: (tmpl: string) => interpolate(tmpl, args),
      })

      if (!result.ok) {
        if (cfg.continue_on_error) {
          return `webhook failed (ignored): ${result.error || result.status}`
        }
        throw new Error(result.error || `webhook returned ${result.status}`)
      }
      const mappedCount = Object.keys(result.mappedVariables || {}).length
      return mappedCount > 0
        ? `webhook ${result.status} (${mappedCount} vars captured)`
        : `webhook ${result.status}`
    }

    case 'close_conversation': {
      if (!args.contactId) throw new Error('close_conversation needs a contact')
      await db
        .from('conversations')
        .update({ status: 'closed', updated_at: new Date().toISOString() })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return 'conversation closed'
    }

    default:
      return `unknown step: ${step.step_type}`
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/**
 * Pick the conversation a send-type step should use. Prefer the id the
 * webhook handed us (it's the one that just got the inbound message);
 * fall back to the contact's conversation for resumed/wait paths and
 * manual engine POSTs. Throws if none exists — send steps have
 * no meaningful target without a conversation.
 */
async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const fromCtx = args.context.conversation_id
  if (fromCtx) return fromCtx
  if (!args.contactId) throw new Error('cannot resolve conversation: no contact')

  const db = supabaseAdmin()
  // With several WhatsApp numbers a contact can have one chat per number
  // (migration 057); continue the one they were most recently active on.
  const { data, error } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .order('last_message_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(1)

  if (error) throw new Error(`conversation lookup failed: ${error.message}`)
  const convId = Array.isArray(data) ? data[0]?.id : (data as any)?.id
  if (convId) return convId as string

  // Auto-heal: If conversation row doesn't exist yet, create it so outbound messages can deliver
  const { data: contact } = await db
    .from('contacts')
    .select('id, user_id')
    .eq('id', args.contactId)
    .eq('account_id', args.automation.account_id)
    .maybeSingle()

  // A brand-new chat opens on the account's default number.
  const number = contact
    ? await getDefaultWhatsAppNumber(db, args.automation.account_id, 'id')
    : null
  if (contact && number) {
    try {
      const { conversation } = await findOrCreateNumberConversation(db, {
        accountId: args.automation.account_id,
        contactId: args.contactId,
        numberId: number.id,
        userId: contact.user_id || args.automation.user_id,
        insertExtras: { status: 'open', unread_count: 0 },
      })
      return conversation.id
    } catch (err) {
      console.warn('[automations] could not open a conversation:', err)
    }
  }

  const prefix = args.triggerEvent === 'tag_added'
    ? 'tag_added automation cannot send'
    : 'cannot send'
  throw new Error(`${prefix}: contact has no existing conversation`)
}

/** Letter, digit or underscore in any script — the "inside a word" test. */
const WORD_CHAR = '[\\p{L}\\p{N}_]'

/**
 * Whole-word keyword test, behind `match_type: 'word'` (issue #409 — a
 * one-letter keyword under `contains` fires on every message containing
 * that letter, e.g. "k" on "thanks").
 *
 * Deliberately NOT `\b`, which is defined against `[A-Za-z0-9_]` and so
 * breaks two cases that matter for WhatsApp traffic:
 *
 *   - A keyword carrying punctuation: `/\bhi!\b/` demands a word character
 *     after the "!", so it never matches "say hi!".
 *   - Any non-Latin script: every character of "안녕" is a non-word
 *     character to `\b`, so `/\b안녕\b/` matches nothing at all.
 *
 * Unicode-aware lookarounds handle both. Note this really is word-based:
 * it won't find "안녕" inside "안녕하세요", because a language that doesn't
 * delimit words with spaces has no word edge there. That's what `contains`
 * is for, and it stays the default.
 *
 * Exported for direct unit testing of the escaping / boundary edges.
 */
export function matchesWholeWord(
  text: string,
  keyword: string,
  caseSensitive = false,
): boolean {
  if (!keyword) return false
  // The keyword is account-supplied free text, so metacharacters have to
  // be literal — otherwise "(" is an unterminated group and RegExp throws.
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`,
    caseSensitive ? 'u' : 'iu',
  )
  return pattern.test(text)
}

export function triggerMatches(automation: Automation, ctx: AutomationContext | undefined): boolean {
  if (automation.trigger_type === 'keyword_match') {
    const cfg = automation.trigger_config as KeywordMatchTriggerConfig
    if (!cfg?.keywords || cfg.keywords.length === 0) return false
    const text = (ctx?.message_text ?? '').toString()
    if (!text) return false
    if (cfg.match_type === 'word') {
      return cfg.keywords.some((raw) =>
        matchesWholeWord(text, raw, cfg.case_sensitive),
      )
    }
    const haystack = cfg.case_sensitive ? text : text.toLowerCase()
    return cfg.keywords.some((raw) => {
      const k = cfg.case_sensitive ? raw : raw.toLowerCase()
      return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k)
    })
  }

  // Match on the tapped button / list-row id (exact). Lets multi-step
  // menus be chained: automation A sends buttons, automation B fires on
  // the reply id and sends the next step.
  if (automation.trigger_type === 'interactive_reply') {
    const cfg = automation.trigger_config as InteractiveReplyTriggerConfig
    const replyId = ctx?.interactive_reply_id
    if (!replyId || !Array.isArray(cfg?.reply_ids) || cfg.reply_ids.length === 0) {
      return false
    }
    return cfg.reply_ids.includes(replyId)
  }

  if (automation.trigger_type === 'tag_added') {
    const cfg = automation.trigger_config as TagTriggerConfig
    const tagId = ctx?.tag_id
    return Boolean(tagId && cfg?.tag_id && cfg.tag_id === tagId)
  }

  return true
}

async function evaluateCondition(cfg: ConditionStepConfig, args: ExecuteArgs): Promise<boolean> {
  const db = supabaseAdmin()
  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return false
      // contact_tags has no account_id column (its RLS keys off the parent
      // contact), so tenant scoping here relies on the contact-ownership
      // guard in runAutomationsForTrigger.
      const { count } = await db
        .from('contact_tags')
        .select('id', { count: 'exact', head: true })
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.operand)
      return (count ?? 0) > 0
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand) return false
      // Scope to the account so the condition can't be turned into a
      // cross-tenant read oracle via the service-role client.
      const { data } = await db
        .from('contacts')
        .select(cfg.operand)
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      const v = (data as Record<string, unknown> | null)?.[cfg.operand]
      return v != null && String(v) === String(cfg.value ?? '')
    }
    case 'message_content': {
      const text = (args.context.message_text ?? '').toString()
      return text.toLowerCase().includes((cfg.value ?? '').toLowerCase())
    }
    case 'time_of_day': {
      // operand form "HH:mm-HH:mm" — true if now is within that window
      // (supports over-midnight ranges like "18:00-09:00").
      const [from, to] = (cfg.operand ?? '').split('-')
      if (!from || !to) return false
      const now = new Date()
      const mins = now.getHours() * 60 + now.getMinutes()
      const parse = (s: string) => {
        const [h, m] = s.split(':').map(Number)
        return (h || 0) * 60 + (m || 0)
      }
      const f = parse(from)
      const t = parse(to)
      return f <= t ? mins >= f && mins < t : mins >= f || mins < t
    }
    default:
      return false
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs = cfg.unit === 'days' ? 86_400_000 : cfg.unit === 'hours' ? 3_600_000 : 60_000
  return Math.max(1_000, cfg.amount * unitMs)
}

/** Mappings that mean "the customer's name". */
const CUSTOMER_NAME_KEYS = new Set([
  'webhook.name',
  'contact.name',
  'customer.name',
  'customer name',
  'name',
])

/** The customer's real name from the event, else the contact, else ''. */
function customerName(args: ExecuteArgs, contactName?: string | null): string {
  const vars = args.context.vars
  const payload = args.context.webhook_payload as Record<string, unknown> | null | undefined
  return pickRealName(
    payload?.name,
    vars?.name,
    vars?.['webhook.name'],
    vars?.['customer name'],
    contactName
  )
}

/**
 * For free text that uses a name variable: make sure `vars.name` holds a
 * real name, reading the contact when the event did not carry one.
 */
async function withCustomerName(text: string, args: ExecuteArgs): Promise<ExecuteArgs> {
  if (!/\{\{\s*(webhook\.|contact\.|vars\.)?name\s*\}\}/i.test(text)) return args
  let name = customerName(args)
  if (!name && args.contactId) {
    const { data } = await supabaseAdmin()
      .from('contacts')
      .select('name')
      .eq('id', args.contactId)
      .maybeSingle()
    name = realName(data?.name)
  }
  if (!name) return args
  return {
    ...args,
    context: {
      ...args.context,
      vars: { ...(args.context.vars ?? {}), name, 'webhook.name': name },
    },
  }
}

function resolveVariableValue(
  templateVar: string,
  args: ExecuteArgs,
  contactName?: string | null,
  contactPhone?: string | null
): string {
  if (!templateVar) return ''
  const trimmed = templateVar.trim()
  if (trimmed.startsWith('static:')) {
    return trimmed.slice(7).trim()
  }

  // Handle {{contact.name}}, {{name}}, {{webhook.payment.id}}, etc.
  const match = trimmed.match(/^\{\{\s*([\w.\s-]+)\s*\}\}$/)
  const key = match ? match[1].trim() : trimmed
  const lower = key.toLowerCase()

  // 0. "The customer's name", however it was picked. The name sent with the
  //    event wins, then the name saved on the contact. Placeholders and
  //    phone numbers never count as a name.
  if (CUSTOMER_NAME_KEYS.has(lower)) {
    return customerName(args, contactName) || NO_NAME_FALLBACK
  }

  // 1. Webhook variables (e.g. "webhook.name", "webhook.amount", "webhook.payment.id", "webhook.customer.name")
  if (lower.startsWith('webhook.') || key.startsWith('webhook.')) {
    const rawPath = key.slice(8).trim()
    const payload = (args.context as any).webhook_payload || (args.context.vars as any)
    const fromPayload = extractValueByPath(payload, rawPath)
    if (fromPayload !== null && fromPayload !== undefined && fromPayload !== '') {
      return String(fromPayload)
    }
    const flattened = (args.context as any).flattened_webhook
    if (flattened) {
      const fromFlat = extractValueByPath(flattened, rawPath)
      if (fromFlat !== null && fromFlat !== undefined && fromFlat !== '') {
        return String(fromFlat)
      }
    }
    if (args.context.vars?.[key] !== undefined && args.context.vars[key] !== '') {
      return String(args.context.vars[key])
    }
    if (args.context.vars?.[rawPath] !== undefined && args.context.vars[rawPath] !== '') {
      return String(args.context.vars[rawPath])
    }
    if (args.context.vars) {
      const fromVars = extractValueByPath(args.context.vars, rawPath)
      if (fromVars !== null && fromVars !== undefined && fromVars !== '') {
        return String(fromVars)
      }
      const foundK = Object.keys(args.context.vars).find(
        (k) => k.toLowerCase() === lower || k.toLowerCase() === rawPath.toLowerCase()
      )
      if (foundK && args.context.vars[foundK] !== undefined && args.context.vars[foundK] !== '') {
        return String(args.context.vars[foundK])
      }
    }
    // Missing field falls back safely without error
    return ''
  }

  if (
    lower === 'contact.phone' ||
    lower === 'phone' ||
    lower === 'customer.phone' ||
    lower === 'mobile'
  ) {
    return (args.context.vars?.phone as string) || contactPhone || ''
  }

  // Check in context.vars (exact match or case-insensitive)
  if (args.context.vars) {
    if (args.context.vars[key] !== undefined) {
      return String(args.context.vars[key])
    }
    const matchedKey = Object.keys(args.context.vars).find((k) => k.toLowerCase() === lower)
    if (matchedKey && args.context.vars[matchedKey] !== undefined) {
      return String(args.context.vars[matchedKey])
    }
  }

  // Check nested path on webhook payload or vars
  const pathVal = extractValueByPath(
    (args.context as any).webhook_payload || (args.context.vars as any),
    key
  )
  if (pathVal !== null && pathVal !== undefined && pathVal !== '') {
    return String(pathVal)
  }

  // Support interpolate expression if it contains {{...}}
  if (trimmed.includes('{{')) {
    return interpolate(trimmed, args)
  }

  return trimmed
}

function interpolate(s: string, args: ExecuteArgs): string {
  return s.replace(/\{\{\s*([\w.\s-]+)\s*\}\}/g, (_, key) => {
    const trimmedKey = String(key).trim()
    const lower = trimmedKey.toLowerCase()

    if (CUSTOMER_NAME_KEYS.has(lower)) {
      return customerName(args) || realName(findSmartName(args.context.vars))
    }

    if (lower.startsWith('webhook.') || trimmedKey.startsWith('webhook.')) {
      const rawPath = trimmedKey.slice(8).trim()
      const payload = (args.context as any).webhook_payload || (args.context.vars as any)
      const val = extractValueByPath(payload, rawPath)
      if (val !== null && val !== undefined && val !== '') return String(val)
      if (args.context.vars?.[trimmedKey] !== undefined) return String(args.context.vars[trimmedKey])
      if (args.context.vars?.[rawPath] !== undefined) return String(args.context.vars[rawPath])
      return ''
    }

    const [ns, prop] = trimmedKey.split('.')
    if (ns === 'message' && prop === 'text') return String(args.context.message_text ?? '')
    if (ns === 'vars' && prop) {
      if (args.context.vars?.[prop] !== undefined) return String(args.context.vars[prop])
      const pLower = prop.toLowerCase()
      if (pLower === 'service') return (args.context.vars?.service as string) || findSmartService(args.context.vars) || ''
      if (pLower === 'city') return (args.context.vars?.city as string) || findSmartCity(args.context.vars) || ''
      if (pLower === 'message' || pLower === 'extra_message' || pLower === 'extramessage') {
        return (args.context.vars?.extra_message as string) || (args.context.vars?.message as string) || findSmartMessage(args.context.vars) || ''
      }
      if (pLower === 'email') return (args.context.vars?.email as string) || findSmartEmail(args.context.vars) || ''
    }
    if (ns === 'contact') {
      if (prop === 'id') return String(args.contactId ?? '')
      if (prop === 'phone') return (args.context.vars?.phone as string) || ''
      if (prop === 'email') return (args.context.vars?.email as string) || findSmartEmail(args.context.vars) || ''
      if (prop === 'company') return (args.context.vars?.company as string) || ''
    }
    if (ns === 'conversation' && prop === 'id') {
      return String(args.context.conversation_id ?? '')
    }
    if (ns === 'automation') {
      if (prop === 'id') return String(args.automation.id ?? '')
      if (prop === 'name') return String(args.automation.name ?? '')
    }
    if (lower === 'phone' || lower === 'mobile') return (args.context.vars?.phone as string) || ''
    if (lower === 'service' || lower === 'services' || lower === 'service_name') {
      return (args.context.vars?.service as string) || findSmartService(args.context.vars) || ''
    }
    if (lower === 'city' || lower === 'location' || lower === 'town' || lower === 'address') {
      return (args.context.vars?.city as string) || findSmartCity(args.context.vars) || ''
    }
    if (lower === 'message' || lower === 'extra_message' || lower === 'extramessage' || lower === 'query' || lower === 'notes') {
      return (args.context.vars?.extra_message as string) || (args.context.vars?.message as string) || findSmartMessage(args.context.vars) || ''
    }
    if (lower === 'email') return (args.context.vars?.email as string) || findSmartEmail(args.context.vars) || ''
    if (args.context.vars?.[trimmedKey] !== undefined) return String(args.context.vars[trimmedKey])
    return ''
  })
}

async function appendResults(
  logId: string | null,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null,
) {
  if (!logId) return
  const db = supabaseAdmin()
  const { data: existing } = await db
    .from('automation_logs')
    .select('steps_executed, status')
    .eq('id', logId)
    .single()
  const merged = [
    ...((existing?.steps_executed as AutomationLogStepResult[] | undefined) ?? []),
    ...newItems,
  ]
  const update: Record<string, unknown> = { steps_executed: merged }
  // Only overwrite status on the outermost scope — nested branches pass null.
  if (status !== null) {
    update.status = status
  }
  if (errorMessage) update.error_message = errorMessage
  await db.from('automation_logs').update(update).eq('id', logId)
}

async function finalizeLog(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null,
) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ status, error_message: errorMessage })
    .eq('id', logId)
}

async function markPending(id: string, status: 'done' | 'failed') {
  await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status })
    .eq('id', id)
}

function scheduleWaitWakeup(ms: number) {
  // Add a small buffer (1000ms) to ensure run_at <= now() in the DB query
  const delay = Math.max(1000, ms + 1000)
  setTimeout(() => {
    drainDuePendingExecutions().catch((err) => {
      console.error('[automations] scheduled wait wakeup error:', err)
    })
  }, delay).unref?.()
}

/**
 * Drain due `automation_pending_executions` rows.
 * Sweeps all pending executions where `run_at <= now()`, claims them,
 * and resumes each execution from the next step.
 */
export async function drainDuePendingExecutions(): Promise<{ processed: number; errors: number }> {
  try {
    const admin = supabaseAdmin()
    const nowIso = new Date().toISOString()
    const { data: due, error } = await admin
      .from('automation_pending_executions')
      .select('*')
      .eq('status', 'pending')
      .lte('run_at', nowIso)
      .order('run_at', { ascending: true })
      .limit(50)

    if (error) {
      console.error('[automations] drain: fetch failed', error.message || error)
      return { processed: 0, errors: 1 }
    }
    if (!due || due.length === 0) return { processed: 0, errors: 0 }

    let processed = 0
    let errors = 0
    for (const row of due) {
      const { data: claim } = await admin
        .from('automation_pending_executions')
        .update({ status: 'running' })
        .eq('id', row.id)
        .eq('status', 'pending')
        .select('id')
        .maybeSingle()
      if (!claim) continue

      try {
        await resumePendingExecution({
          id: row.id as string,
          automation_id: row.automation_id as string,
          account_id: row.account_id as string,
          user_id: row.user_id as string,
          contact_id: (row.contact_id as string | null) ?? null,
          log_id: (row.log_id as string | null) ?? null,
          parent_step_id: (row.parent_step_id as string | null) ?? null,
          branch: (row.branch as 'yes' | 'no' | null) ?? null,
          next_step_position: row.next_step_position as number,
          context: (row.context as AutomationContext) ?? {},
        })
        processed++
      } catch (err) {
        console.error('[automations] drain: failed to resume pending execution', row.id, err)
        errors++
      }
    }
    return { processed, errors }
  } catch (globalErr) {
    console.error('[automations] drainDuePendingExecutions error:', globalErr)
    return { processed: 0, errors: 1 }
  }
}

