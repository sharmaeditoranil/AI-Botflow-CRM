"use client"

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useRef,
  type ReactNode,
} from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { extractVariableIndices } from "@/lib/whatsapp/template-validators"
import {
  ArrowLeft,
  ChevronDown,
  Plus,
  Trash2,
  GripVertical,
  MessageSquare,
  FileText,
  Tag,
  TagIcon,
  UserCheck,
  PencilLine,
  Briefcase,
  Hourglass,
  GitBranch,
  Webhook,
  CircleSlash,
  Zap,
  Loader2,
  ArrowDown,
  ArrowUp,
  MousePointerClick,
  List,
  Copy,
  Check,
  Eye,
  EyeOff,
  RefreshCw,
  Upload,
  ImageIcon,
  Video,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { SchedulePicker, defaultSchedule } from "./schedule-picker"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type {
  AccountMember,
  AutomationStepType,
  AutomationTriggerType,
  CustomField,
  InteractiveMessagePayload,
  KeywordMatchTriggerConfig,
  MessageTemplate,
  Tag as TagRecord,
} from "@/types"
import {
  InteractiveBuilder,
  blankButtonsPayload,
  blankListPayload,
} from "@/components/interactive/interactive-builder"
import { createClient } from "@/lib/supabase/client"
import { interactivePayloadPreviewText } from "@/lib/whatsapp/interactive"
import { uploadAccountMedia, MEDIA_MAX_BYTES_BY_KIND } from "@/lib/storage/upload-media"
import { type MediaHeaderKind } from "@/lib/whatsapp/media-header-types"
import {
  childPath,
  insertAt,
  mapAtPath,
  moveAt,
  removeAt,
  type ParentScope,
  type StepPath,
} from "@/lib/automations/builder-tree"
import { cn } from "@/lib/utils"

// ------------------------------------------------------------
// Types (builder-local — mirror the flattened rows we POST)
// ------------------------------------------------------------

export interface BuilderStep {
  /** Client id; the API assigns real UUIDs server-side. */
  cid: string
  step_type: AutomationStepType
  step_config: Record<string, unknown>
  branches?: { yes: BuilderStep[]; no: BuilderStep[] }
}

export interface BuilderInitial {
  id?: string
  name: string
  description: string
  trigger_type: AutomationTriggerType
  trigger_config: Record<string, unknown>
  is_active: boolean
  steps: BuilderStep[]
}

// ------------------------------------------------------------
// Step metadata — one source of truth for icon + label + border color
// ------------------------------------------------------------

interface StepMeta {
  label: string
  icon: typeof Zap
  /** Left-border accent color per spec. */
  border: string
}

const STEP_META: Record<AutomationStepType, StepMeta> = {
  send_message: { label: "send_message", icon: MessageSquare, border: "border-l-primary" },
  send_buttons: { label: "send_buttons", icon: MousePointerClick, border: "border-l-primary" },
  send_list: { label: "send_list", icon: List, border: "border-l-primary" },
  send_template: { label: "send_template", icon: FileText, border: "border-l-primary" },
  add_tag: { label: "add_tag", icon: Tag, border: "border-l-primary" },
  remove_tag: { label: "remove_tag", icon: TagIcon, border: "border-l-primary" },
  assign_conversation: { label: "assign_conversation", icon: UserCheck, border: "border-l-primary" },
  update_contact_field: { label: "update_contact_field", icon: PencilLine, border: "border-l-primary" },
  create_deal: { label: "create_deal", icon: Briefcase, border: "border-l-primary" },
  wait: { label: "wait", icon: Hourglass, border: "border-l-border" },
  condition: { label: "condition", icon: GitBranch, border: "border-l-amber-500" },
  send_webhook: { label: "send_webhook", icon: Webhook, border: "border-l-primary" },
  close_conversation: { label: "close_conversation", icon: CircleSlash, border: "border-l-primary" },
}

const ADDABLE_STEPS: AutomationStepType[] = [
  "send_message",
  "send_buttons",
  "send_list",
  "send_template",
  "send_webhook",
  "add_tag",
  "remove_tag",
  "assign_conversation",
  "update_contact_field",
  "create_deal",
  "wait",
  "condition",
  "close_conversation",
]

const TRIGGER_OPTIONS: { value: AutomationTriggerType }[] = [
  { value: "new_message_received" },
  { value: "first_inbound_message" },
  { value: "keyword_match" },
  { value: "interactive_reply" },
  { value: "new_contact_created" },
  { value: "conversation_assigned" },
  { value: "tag_added" },
  { value: "time_based" },
  { value: "incoming_webhook" },
]

function cid(): string {
  return (
    "c_" +
    (typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36))
  )
}

// The send_buttons / send_list step_config IS an InteractiveMessagePayload,
// but step_config is typed generically as Record<string, unknown>. These two
// helpers hold the single unavoidable structural cast in one place so a
// payload-shape change has one seam to update instead of four scattered
// `as unknown as` sites.
function toStepConfig(p: InteractiveMessagePayload): Record<string, unknown> {
  return p as unknown as Record<string, unknown>
}
function asInteractive(cfg: Record<string, unknown>): InteractiveMessagePayload {
  return cfg as unknown as InteractiveMessagePayload
}

function blankConfig(type: AutomationStepType): Record<string, unknown> {
  switch (type) {
    case "send_message":
      return { text: "" }
    case "send_buttons":
      return toStepConfig(blankButtonsPayload())
    case "send_list":
      return toStepConfig(blankListPayload())
    case "send_template":
      return { template_name: "", language: "en_US", header_media_url: "" }
    case "add_tag":
    case "remove_tag":
      return { tag_id: "" }
    case "assign_conversation":
      return { mode: "round_robin" }
    case "update_contact_field":
      return { field: "name", value: "" }
    case "create_deal":
      return { pipeline_id: "", stage_id: "", title: "", value: 0 }
    case "wait":
      return { amount: 1, unit: "hours" }
    case "condition":
      return { subject: "tag_presence", operand: "", value: "" }
    case "send_webhook":
      return {
        url: "",
        method: "POST",
        payload_mode: "auto",
        auth_type: "none",
        headers: {},
        header_items: [],
        body_fields: [
          { key: "name", value: "{{contact.name}}" },
          { key: "phone", value: "{{contact.phone}}" },
          { key: "message", value: "{{message.text}}" },
        ],
        body_template: "",
        query_params: [],
        response_mappings: [],
        timeout_ms: 10000,
        retry_count: 1,
        continue_on_error: false,
      }
    case "close_conversation":
      return {}
    default:
      return {}
  }
}

// ------------------------------------------------------------
// Account resources (tags, members, approved templates, pipelines)
//
// Loaded once at the builder root and shared via context so the
// tag / agent / template pickers below can offer existing resources
// by name instead of asking the user to paste raw UUIDs. Every picker
// falls back to a raw input when its list is empty (fresh account or
// an older deployment), so an automation is always authorable.
// ------------------------------------------------------------

interface AutomationResources {
  tags: TagRecord[]
  members: AccountMember[]
  templates: MessageTemplate[]
  customFields: CustomField[]
  pipelines: PipelineOption[]
  stages: PipelineStageOption[]
  webhookFields?: string[]
  samplePayload?: Record<string, unknown>
}

interface PipelineOption {
  id: string
  name: string
}

interface PipelineStageOption {
  id: string
  name: string
  pipeline_id: string
  position: number
}

const ResourcesContext = createContext<AutomationResources>({
  tags: [],
  members: [],
  templates: [],
  customFields: [],
  pipelines: [],
  stages: [],
  webhookFields: [],
})

function useResources(): AutomationResources {
  return useContext(ResourcesContext)
}

function ResourcesProvider({
  children,
  triggerConfig,
  triggerType,
  automationId,
}: {
  children: ReactNode
  triggerConfig?: Record<string, unknown>
  triggerType?: AutomationTriggerType
  automationId?: string
}) {
  const [tags, setTags] = useState<TagRecord[]>([])
  const [members, setMembers] = useState<AccountMember[]>([])
  const [templates, setTemplates] = useState<MessageTemplate[]>([])
  const [customFields, setCustomFields] = useState<CustomField[]>([])
  const [pipelines, setPipelines] = useState<PipelineOption[]>([])
  const [stages, setStages] = useState<PipelineStageOption[]>([])
  const [liveDetectedFields, setLiveDetectedFields] = useState<string[]>([])
  const [liveSamplePayload, setLiveSamplePayload] = useState<Record<string, unknown> | null>(null)

  useEffect(() => {
    if (!automationId || triggerType !== "incoming_webhook") return
    let active = true

    const poll = async () => {
      try {
        const res = await fetch(`/api/automations/${automationId}`, { cache: "no-store" })
        if (!res.ok || !active) return
        const data = await res.json()
        const fields = data?.automation?.trigger_config?.detected_fields
        if (Array.isArray(fields) && fields.length > 0 && active) {
          setLiveDetectedFields(fields)
        }
        const sample = data?.automation?.trigger_config?.sample_payload
        if (sample && typeof sample === "object" && active) {
          setLiveSamplePayload(sample as Record<string, unknown>)
        }
      } catch {}
    }

    const interval = setInterval(poll, 4000)
    return () => {
      active = false
      clearInterval(interval)
    }
  }, [automationId, triggerType])

  const samplePayload = useMemo(() => {
    return (
      liveSamplePayload ||
      (triggerConfig?.sample_payload as Record<string, unknown>) ||
      undefined
    )
  }, [liveSamplePayload, triggerConfig])

  const webhookFields = useMemo(() => {
    const detected: string[] = []
    const sourceFields = [
      ...(Array.isArray(triggerConfig?.detected_fields) ? triggerConfig.detected_fields : []),
      ...liveDetectedFields,
    ]
    for (const f of sourceFields) {
      if (typeof f === "string" && f.trim()) detected.push(f.trim())
    }
    const sample = samplePayload
    if (sample && typeof sample === "object") {
      for (const k of Object.keys(sample)) {
        if (typeof k === "string" && k.trim() && !detected.includes(k.trim())) {
          detected.push(k.trim())
        }
      }
    }
    if (triggerConfig?.phone_path && typeof triggerConfig.phone_path === "string") {
      detected.push(triggerConfig.phone_path.trim())
    }
    if (triggerConfig?.name_path && typeof triggerConfig.name_path === "string") {
      detected.push(triggerConfig.name_path.trim())
    }
    return Array.from(new Set(detected))
  }, [triggerConfig, liveDetectedFields, samplePayload])

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()

    // Tags, templates and custom fields come straight from the DB — RLS
    // scopes them to the caller's account. Only APPROVED templates can
    // actually be sent (anything else 400s at send time), matching the
    // broadcast picker.
    void (async () => {
      const [tagsRes, templatesRes, customFieldsRes, pipelinesRes, stagesRes] =
        await Promise.all([
          supabase.from("tags").select("*").order("name"),
          supabase
            .from("message_templates")
            .select("*")
            .eq("status", "APPROVED")
            .order("name"),
          supabase.from("custom_fields").select("*").order("field_name"),
          supabase.from("pipelines").select("id, name").order("name"),
          supabase
            .from("pipeline_stages")
            .select("id, name, pipeline_id, position")
            .order("position"),
        ])
      if (cancelled) return
      setTags((tagsRes.data as TagRecord[] | null) ?? [])
      setTemplates((templatesRes.data as MessageTemplate[] | null) ?? [])
      setCustomFields((customFieldsRes.data as CustomField[] | null) ?? [])
      setPipelines((pipelinesRes.data as PipelineOption[] | null) ?? [])
      setStages((stagesRes.data as PipelineStageOption[] | null) ?? [])
    })()

    // Members go through the API so we inherit its email-visibility
    // rules (agents/viewers don't see emails). Unreachable on older
    // deployments → pickers fall back to a raw agent-id input.
    void (async () => {
      try {
        const res = await fetch("/api/account/members", { cache: "no-store" })
        if (!res.ok) return
        const json = (await res.json()) as { members?: AccountMember[] }
        if (!cancelled) setMembers(json.members ?? [])
      } catch {
        // Members endpoint absent — caller falls back to raw input.
      }
    })()

    return () => {
      cancelled = true
    }
  }, [])

  return (
    <ResourcesContext.Provider
      value={{ tags, members, templates, customFields, pipelines, stages, webhookFields, samplePayload }}
    >
      {children}
    </ResourcesContext.Provider>
  )
}

const SELECT_CLASS =
  "w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none"

/** Tag dropdown by name + color, storing the tag's id. Falls back to a
 *  raw id input when no tags exist yet. */
function TagSelect({
  value,
  onChange,
  t,
}: {
  value: string
  onChange: (v: string) => void
  t: ReturnType<typeof useTranslations>
}) {
  const { tags } = useResources()
  // Never ask for a raw tag id: with no tags yet, point to where they're made.
  if (tags.length === 0 && !value) {
    return (
      <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
        {t("tags.none")}{" "}
        <a href="/settings?tab=tags" className="font-medium text-primary hover:underline">
          {t("tags.create")}
        </a>
      </p>
    )
  }
  const selected = tags.find((t) => t.id === value)
  return (
    <div className="flex items-center gap-2">
      <span
        className="h-3 w-3 shrink-0 rounded-full border border-border"
        style={{ backgroundColor: selected?.color ?? "transparent" }}
        aria-hidden
      />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">{t("tags.select")}</option>
        {tags.map((tg) => (
          <option key={tg.id} value={tg.id}>
            {tg.name}
          </option>
        ))}
        {/* Preserve a saved tag that's since been deleted so editing an
            existing automation doesn't silently drop it. */}
        {value && !selected && (
          <option value={value}>{t("tags.unknown", { id: value })}</option>
        )}
      </select>
    </div>
  )
}

/** Contact-field dropdown for "Update Contact Field": built-in columns plus
 *  any account custom fields (stored as `custom:<id>`). A saved custom field
 *  that's since been deleted is preserved as a labelled option so editing an
 *  existing automation doesn't silently drop it. */
function ContactFieldSelect({
  value,
  onChange,
  t,
}: {
  value: string
  onChange: (v: string) => void
  t: ReturnType<typeof useTranslations>
}) {
  const { customFields } = useResources()
  const customValue = value.startsWith("custom:") ? value : ""
  const knownCustom =
    customValue && customFields.some((f) => `custom:${f.id}` === customValue)
  return (
    <select
      value={value || "name"}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="name">{t("fields.name")}</option>
      <option value="email">{t("fields.email")}</option>
      <option value="company">{t("fields.company")}</option>
      {customFields.length > 0 && (
        <optgroup label={t("fields.customFields")}>
          {customFields.map((f) => (
            <option key={f.id} value={`custom:${f.id}`}>
              {f.field_name}
            </option>
          ))}
        </optgroup>
      )}
      {customValue && !knownCustom && (
        <option value={customValue}>{t("fields.unknown", { id: customValue })}</option>
      )}
    </select>
  )
}

/** Agent dropdown by name, storing the member's user_id. Falls back to
 *  a raw id input when the member list is unavailable. */
function AgentSelect({
  value,
  onChange,
  t,
}: {
  value: string
  onChange: (v: string) => void
  t: ReturnType<typeof useTranslations>
}) {
  const { members } = useResources()
  if (members.length === 0) {
    return (
      <Input
        placeholder={t("agents.placeholder")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    )
  }
  const selected = members.find((m) => m.user_id === value)
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">{t("agents.select")}</option>
      {members.map((m) => (
        <option key={m.user_id} value={m.user_id}>
          {m.full_name || m.email || m.user_id}
        </option>
      ))}
      {value && !selected && (
        <option value={value}>{t("agents.unknown", { id: value })}</option>
      )}
    </select>
  )
}

/** Pipeline + stage picker for Create Deal. The automation stores ids because
 *  the engine writes directly to deals, but authors should choose by name. */
function DealPipelineFields({
  pipelineId,
  stageId,
  onChange,
  t,
}: {
  pipelineId: string
  stageId: string
  onChange: (patch: { pipeline_id: string; stage_id: string }) => void
  t: ReturnType<typeof useTranslations>
}) {
  const { pipelines, stages } = useResources()

  if (pipelines.length === 0) {
    return (
      <>
        <FieldBlock label={t("pipelines.pipelineIdLabel")}>
          <Input
            value={pipelineId}
            onChange={(e) =>
              onChange({ pipeline_id: e.target.value, stage_id: stageId })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t("pipelines.stageIdLabel")}>
          <Input
            value={stageId}
            onChange={(e) =>
              onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    )
  }

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId)
  const stageOptions = stages.filter((s) => s.pipeline_id === pipelineId)
  const selectedStage = stageOptions.find((s) => s.id === stageId)

  return (
    <>
      <FieldBlock label={t("pipelines.pipelineLabel")}>
        <select
          value={pipelineId}
          onChange={(e) => {
            const nextPipelineId = e.target.value
            const firstStage = stages.find(
              (s) => s.pipeline_id === nextPipelineId
            )
            onChange({
              pipeline_id: nextPipelineId,
              stage_id: firstStage?.id ?? "",
            })
          }}
          className={SELECT_CLASS}
        >
          <option value="">{t("pipelines.selectPipeline")}</option>
          {pipelines.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {pipelineId && !selectedPipeline && (
            <option value={pipelineId}>{t("pipelines.unknownPipeline", { id: pipelineId })}</option>
          )}
        </select>
      </FieldBlock>
      <FieldBlock label={t("pipelines.stageLabel")}>
        <select
          value={stageId}
          onChange={(e) =>
            onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
          }
          className={SELECT_CLASS}
          disabled={!pipelineId || stageOptions.length === 0}
        >
          <option value="">
            {pipelineId ? t("pipelines.selectStage") : t("pipelines.selectPipelineFirst")}
          </option>
          {stageOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          {stageId && pipelineId && !selectedStage && (
            <option value={stageId}>{t("pipelines.unknownStage", { id: stageId })}</option>
          )}
        </select>
      </FieldBlock>
    </>
  )
}

function WebhookVariablesMenu({
  onSelect,
  availableFields = [],
  samplePayload,
}: {
  onSelect: (field: string) => void
  availableFields?: string[]
  samplePayload?: Record<string, unknown>
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const menuRef = useRef<HTMLDivElement>(null)

  // Default common webhook fields (guarantees options exist even before first webhook is received)
  const commonWebhookFields = [
    "name",
    "amount",
    "course",
    "order.id",
    "payment.id",
    "date",
    "phone",
    "email",
    "created_at",
  ]

  const mergedFields = useMemo(() => {
    const set = new Set<string>()
    // Detected fields first
    for (const f of availableFields) {
      const clean = f.startsWith("webhook.") ? f.slice(8) : f
      if (clean.trim()) set.add(clean.trim())
    }
    // Then common defaults
    for (const f of commonWebhookFields) {
      if (!set.has(f)) set.add(f)
    }
    const all = Array.from(set)
    if (!search.trim()) return all
    const q = search.toLowerCase()
    return all.filter((f) => f.toLowerCase().includes(q))
  }, [availableFields, search])

  const getSampleVal = (field: string): string | null => {
    if (!samplePayload) return null
    const clean = field.startsWith("webhook.") ? field.slice(8) : field
    if (clean in samplePayload && samplePayload[clean] !== undefined && samplePayload[clean] !== null) {
      return String(samplePayload[clean]).slice(0, 32)
    }
    const cleanLower = clean.toLowerCase()
    const under = cleanLower.replace(/\./g, "_")
    const dot = cleanLower.replace(/_/g, ".")
    for (const [k, v] of Object.entries(samplePayload)) {
      const kLower = k.toLowerCase()
      if (
        kLower === cleanLower ||
        kLower === under ||
        kLower === dot ||
        kLower.endsWith(`.${cleanLower}`) ||
        kLower.endsWith(`.${under}`) ||
        kLower.endsWith(`.${dot}`)
      ) {
        if (v !== null && v !== undefined) {
          return String(v).slice(0, 32)
        }
      }
    }
    return null
  }

  useEffect(() => {
    if (!open) return
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [open])

  return (
    <div className="relative inline-block" ref={menuRef}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="text-[10px] px-1.5 py-0.5 rounded bg-muted hover:bg-primary/20 hover:text-primary text-muted-foreground transition-colors flex items-center gap-1 font-medium"
      >
        <Webhook className="h-3 w-3 text-primary" />
        <span>Webhook Variables</span>
        <ChevronDown className={cn("h-2.5 w-2.5 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 w-72 rounded-md border border-border bg-popover p-2 shadow-xl">
          <div className="flex items-center justify-between pb-1.5 border-b border-border/60">
            <span className="font-semibold text-foreground text-[11px] flex items-center gap-1">
              <Webhook className="h-3 w-3 text-primary" /> Webhook Variables
            </span>
            {availableFields.length > 0 && (
              <Badge variant="outline" className="text-[9px] bg-emerald-500/10 text-emerald-500 border-emerald-500/20 py-0 px-1 font-normal">
                {availableFields.length} detected
              </Badge>
            )}
          </div>

          <div className="py-1.5">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search or enter field (e.g. amount)..."
              className="h-7 text-xs bg-muted/60"
              autoFocus
            />
          </div>

          <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
            {mergedFields.map((field) => {
              const isDetected = availableFields.some(
                (af) => af === field || af === `webhook.${field}` || af.toLowerCase() === field.toLowerCase()
              )
              const varString = `webhook.${field}`
              const sampleVal = getSampleVal(field)
              return (
                <button
                  key={field}
                  type="button"
                  onClick={() => {
                    onSelect(varString)
                    setOpen(false)
                  }}
                  className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left font-mono text-[11px] text-foreground hover:bg-primary/10 hover:text-primary transition-colors gap-2"
                >
                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="truncate">{varString}</span>
                    {sampleVal && (
                      <span className="truncate text-[10px] font-sans text-muted-foreground/80 font-normal">
                        {sampleVal}
                      </span>
                    )}
                  </div>
                  {isDetected && (
                    <span className="text-[9px] font-sans px-1 rounded bg-emerald-500/15 text-emerald-500 shrink-0">
                      Detected
                    </span>
                  )}
                </button>
              )
            })}

            {search.trim() && !mergedFields.includes(search.trim()) && (
              <button
                type="button"
                onClick={() => {
                  const raw = search.trim()
                  const finalVal = raw.startsWith("webhook.") ? raw : `webhook.${raw}`
                  onSelect(finalVal)
                  setOpen(false)
                }}
                className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left font-mono text-[11px] text-primary hover:bg-primary/15 transition-colors border border-dashed border-primary/40 mt-1"
              >
                <span className="truncate">
                  + Custom: {search.trim().startsWith("webhook.") ? search.trim() : `webhook.${search.trim()}`}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** Template dropdown showing approved templates by name + language,
 *  storing both template_name and language. Falls back to manual name +
 *  language inputs when no approved templates are synced yet. */
function SendTemplateFields({
  templateName,
  language,
  variables = {},
  headerMediaUrl = "",
  onChange,
  t,
}: {
  templateName: string
  language: string
  variables?: Record<string, string>
  headerMediaUrl?: string
  onChange: (patch: {
    template_name: string
    language: string
    variables?: Record<string, string>
    header_media_url?: string
  }) => void
  t: ReturnType<typeof useTranslations>
}) {
  const { templates, webhookFields, samplePayload } = useResources()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [uploadingMedia, setUploadingMedia] = useState(false)
  const [showUrlInput, setShowUrlInput] = useState(false)

  // Find currently selected template
  const selectedTemplate = useMemo(() => {
    if (!templateName) return null
    return (
      templates.find(
        (tmpl) =>
          tmpl.name === templateName &&
          (!language || tmpl.language === language || tmpl.language?.startsWith(language))
      ) || null
    )
  }, [templateName, language, templates])

  // Media header type required by this template (image / video / document)
  const mediaHeaderType = useMemo<MediaHeaderKind | null>(() => {
    if (!selectedTemplate?.header_type) return null
    if (
      selectedTemplate.header_type === "image" ||
      selectedTemplate.header_type === "video" ||
      selectedTemplate.header_type === "document"
    ) {
      return selectedTemplate.header_type as MediaHeaderKind
    }
    return null
  }, [selectedTemplate])

  // Seed headerMediaUrl from template's stored header_media_url if not set
  useEffect(() => {
    if (mediaHeaderType && !headerMediaUrl && selectedTemplate?.header_media_url) {
      onChange({
        template_name: templateName,
        language,
        variables,
        header_media_url: selectedTemplate.header_media_url,
      })
    }
  }, [mediaHeaderType, selectedTemplate?.header_media_url, headerMediaUrl, templateName, language, variables, onChange])

  // Extract variable indices from body text (e.g. [1, 2])
  const detectedIndices = useMemo(() => {
    if (!selectedTemplate?.body_text) return []
    return extractVariableIndices(selectedTemplate.body_text)
  }, [selectedTemplate])

  const handleFileUpload = async (file: File) => {
    if (!mediaHeaderType) return
    const maxBytes = MEDIA_MAX_BYTES_BY_KIND[mediaHeaderType]
    if (file.size > maxBytes) {
      toast.error(
        `File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Limit is ${Math.round(maxBytes / 1024 / 1024)} MB.`
      )
      return
    }

    setUploadingMedia(true)
    try {
      const { publicUrl } = await uploadAccountMedia("chat-media", file)
      onChange({
        template_name: templateName,
        language,
        variables,
        header_media_url: publicUrl,
      })
      toast.success(
        mediaHeaderType === "image"
          ? "Header image uploaded successfully!"
          : mediaHeaderType === "video"
            ? "Header video uploaded successfully!"
            : "Header document uploaded successfully!"
      )
    } catch (err: any) {
      console.error("Header upload error:", err)
      toast.error(err?.message || "Failed to upload file")
    } finally {
      setUploadingMedia(false)
    }
  }

  if (templates.length === 0) {
    return (
      <>
        <FieldBlock label={t("templates.templateNameLabel")}>
          <Input
            value={templateName}
            onChange={(e) =>
              onChange({ template_name: e.target.value, language, variables, header_media_url: headerMediaUrl })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t("templates.languageLabel")}>
          <Input
            value={language}
            onChange={(e) =>
              onChange({ template_name: templateName, language: e.target.value, variables, header_media_url: headerMediaUrl })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    )
  }

  // Encode name + language in the option value so two templates that
  // share a name across languages stay distinct.
  const toValue = (name: string, lang: string) => `${name}::${lang}`
  const current = templateName ? toValue(templateName, language) : ""
  const hasMatch = templates.some(
    (tmpl) => toValue(tmpl.name, tmpl.language ?? "en_US") === current,
  )

  const handleVarChange = (idx: number, val: string) => {
    const updated = { ...variables, [String(idx)]: val }
    onChange({ template_name: templateName, language, variables: updated, header_media_url: headerMediaUrl })
  }

  return (
    <div className="space-y-3">
      <FieldBlock label={t("templates.templateLabel")}>
        <select
          value={current}
          onChange={(e) => {
            const [name, lang] = e.target.value.split("::")
            const newTmpl = templates.find((t) => t.name === name && (!lang || t.language === lang))
            const defaultMediaUrl = (newTmpl?.header_type && newTmpl.header_type !== "text") ? (newTmpl.header_media_url || "") : ""
            onChange({
              template_name: name ?? "",
              language: lang ?? "",
              variables,
              header_media_url: defaultMediaUrl,
            })
          }}
          className={SELECT_CLASS}
        >
          <option value="">{t("templates.select")}</option>
          {templates.map((tmpl) => {
            const lang = tmpl.language ?? "en_US"
            return (
              <option key={tmpl.id} value={toValue(tmpl.name, lang)}>
                {tmpl.name} ({lang})
              </option>
            )
          })}
          {current && !hasMatch && (
            <option value={current}>
              {t("templates.unknown", { name: templateName, lang: language || t("templates.unknownLang") })}
            </option>
          )}
        </select>
      </FieldBlock>

      {/* Media Header Upload UI (when template has an IMAGE / VIDEO / DOCUMENT header) */}
      {selectedTemplate && mediaHeaderType && (
        <div className="space-y-2.5 rounded-lg border border-primary/25 bg-primary/[0.04] p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              {mediaHeaderType === "image" && <ImageIcon className="h-4 w-4 text-emerald-500" />}
              {mediaHeaderType === "video" && <Video className="h-4 w-4 text-blue-500" />}
              {mediaHeaderType === "document" && <FileText className="h-4 w-4 text-amber-500" />}
              <span className="text-xs font-semibold text-foreground capitalize">
                Header {mediaHeaderType}
              </span>
              <Badge variant="outline" className="text-[10px] bg-emerald-500/10 text-emerald-500 border-emerald-500/20 py-0 px-1.5 font-medium">
                Required
              </Badge>
            </div>
            <button
              type="button"
              onClick={() => setShowUrlInput(!showUrlInput)}
              className="text-[11px] text-muted-foreground hover:text-foreground underline transition-colors"
            >
              {showUrlInput ? "Use File Upload" : "Enter URL instead"}
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept={
              mediaHeaderType === "image"
                ? "image/jpeg,image/png"
                : mediaHeaderType === "video"
                  ? "video/mp4,video/3gpp"
                  : "application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt"
            }
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void handleFileUpload(file)
              e.target.value = ""
            }}
          />

          {showUrlInput ? (
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium text-muted-foreground">
                Public Media URL ({mediaHeaderType}):
              </label>
              <div className="flex items-center gap-2">
                <Input
                  value={headerMediaUrl}
                  onChange={(e) =>
                    onChange({
                      template_name: templateName,
                      language,
                      variables,
                      header_media_url: e.target.value,
                    })
                  }
                  placeholder={`https://example.com/media.${mediaHeaderType === "image" ? "jpg" : mediaHeaderType === "video" ? "mp4" : "pdf"}`}
                  className="font-mono text-xs bg-muted/60"
                />
                {headerMediaUrl && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground hover:text-red-400"
                    onClick={() =>
                      onChange({
                        template_name: templateName,
                        language,
                        variables,
                        header_media_url: "",
                      })
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {headerMediaUrl ? (
                <div className="space-y-2">
                  {mediaHeaderType === "image" && (
                    <div className="relative rounded-lg overflow-hidden border border-border bg-black/40 max-h-48 flex items-center justify-center">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={headerMediaUrl}
                        alt="Header preview"
                        className="max-h-48 w-full object-contain"
                      />
                    </div>
                  )}
                  {mediaHeaderType === "video" && (
                    <div className="rounded-lg overflow-hidden border border-border bg-black max-h-48">
                      <video
                        controls
                        src={headerMediaUrl}
                        className="max-h-48 w-full object-contain"
                      />
                    </div>
                  )}
                  {mediaHeaderType === "document" && (
                    <div className="flex items-center gap-2.5 p-2.5 rounded-lg border border-border bg-background/50 text-xs">
                      <FileText className="h-5 w-5 text-amber-500 shrink-0" />
                      <span className="font-mono truncate flex-1 text-[11px] text-foreground">
                        {headerMediaUrl}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingMedia}
                      onClick={() => fileInputRef.current?.click()}
                      className="h-7 text-xs flex items-center gap-1.5"
                    >
                      {uploadingMedia ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Upload className="h-3.5 w-3.5" />
                      )}
                      <span>Change {mediaHeaderType}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        onChange({
                          template_name: templateName,
                          language,
                          variables,
                          header_media_url: "",
                        })
                      }
                      className="h-7 text-xs text-muted-foreground hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5 mr-1" />
                      Remove
                    </Button>
                  </div>
                </div>
              ) : (
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className="group flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed border-border/80 hover:border-primary/60 bg-muted/20 hover:bg-muted/40 p-4 transition-all cursor-pointer text-center"
                >
                  {uploadingMedia ? (
                    <Loader2 className="h-7 w-7 text-primary animate-spin" />
                  ) : (
                    <div className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/10 text-primary group-hover:scale-105 transition-transform">
                      <Upload className="h-4 w-4" />
                    </div>
                  )}
                  <div className="text-xs font-semibold text-foreground">
                    {uploadingMedia ? `Uploading ${mediaHeaderType}...` : `Click to Upload ${mediaHeaderType.toUpperCase()}`}
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    {mediaHeaderType === "image"
                      ? "JPEG or PNG, up to 5 MB"
                      : mediaHeaderType === "video"
                        ? "MP4 or 3GP, up to 16 MB"
                        : "PDF or Office document, up to 16 MB"}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Template Preview (if selected) */}
      {selectedTemplate && (
        <div className="rounded border border-border/40 bg-muted/20 p-2.5 text-xs">
          <div className="text-[11px] font-medium text-muted-foreground mb-1.5 flex items-center justify-between">
            <span>Template Preview:</span>
            {mediaHeaderType && (
              <span className="text-[10px] capitalize text-primary font-mono">
                [{mediaHeaderType} Header]
              </span>
            )}
          </div>
          {mediaHeaderType === "image" && headerMediaUrl && (
            <div className="mb-2 relative rounded overflow-hidden max-h-36 bg-black/30 border border-border/40">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={headerMediaUrl} alt="Header" className="w-full h-36 object-contain" />
            </div>
          )}
          <p className="whitespace-pre-line text-muted-foreground/90 font-mono text-[11px]">
            {selectedTemplate.body_text}
          </p>
        </div>
      )}

      {/* Variables Mapping UI */}
      {detectedIndices.length > 0 && (
        <div className="space-y-2 rounded-md border border-border bg-card/60 p-3">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-foreground">
              Template Variables ({detectedIndices.length})
            </label>
            <span className="text-[10px] text-muted-foreground">
              Map values for template placeholders
            </span>
          </div>

          <div className="space-y-2.5">
            {detectedIndices.map((idx) => {
              const strIdx = String(idx)
              const val = variables[strIdx] ?? ""
              return (
                <div key={idx} className="space-y-1.5 rounded border border-border/50 bg-background/50 p-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Badge variant="outline" className="font-mono text-[11px] bg-primary/10 text-primary border-primary/20">
                        {`{{${idx}}}`}
                      </Badge>
                      <span className="text-[11px] text-muted-foreground font-medium">Variable {idx}</span>
                    </div>
                    {/* Quick chips */}
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={() => handleVarChange(idx, "{{contact.name}}")}
                        className="text-[10px] px-1.5 py-0.5 rounded bg-muted hover:bg-primary/20 hover:text-primary text-muted-foreground transition-colors"
                      >
                        + Name
                      </button>
                      <button
                        type="button"
                        onClick={() => handleVarChange(idx, "{{contact.phone}}")}
                        className="text-[10px] px-1.5 py-0.5 rounded bg-muted hover:bg-primary/20 hover:text-primary text-muted-foreground transition-colors"
                      >
                        + Phone
                      </button>
                      <WebhookVariablesMenu
                        onSelect={(v) => handleVarChange(idx, v)}
                        availableFields={webhookFields}
                        samplePayload={samplePayload}
                      />
                    </div>
                  </div>
                  <Input
                    value={val}
                    onChange={(e) => handleVarChange(idx, e.target.value)}
                    placeholder="e.g. webhook.name, webhook.amount, {{contact.name}}"
                    className="font-mono text-xs h-8 bg-muted/60"
                  />
                </div>
              )
            })}
          </div>
          <p className="text-[10px] text-muted-foreground">
            Note: If left blank, it will automatically use the lead&apos;s name or fallback value.
          </p>
        </div>
      )}
    </div>
  )
}

// ------------------------------------------------------------
// Main builder component
// ------------------------------------------------------------

export function AutomationBuilder({ initial }: { initial: BuilderInitial }) {
  const router = useRouter()
  const t = useTranslations("Automations.builder")
  const isEditing = !!initial.id
  const [state, setState] = useState<BuilderInitial>(initial)
  const [saving, setSaving] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  function patchTop<K extends keyof BuilderInitial>(key: K, value: BuilderInitial[K]) {
    setState((s) => ({ ...s, [key]: value }))
  }

  // --- Step tree mutations (immutable) ---

  function updateStep(path: StepPath, updater: (s: BuilderStep) => BuilderStep) {
    setState((s) => ({ ...s, steps: mapAtPath(s.steps, path, updater) }))
  }

  function addStepAt(parent: ParentScope, index: number, type: AutomationStepType) {
    const node: BuilderStep = {
      cid: cid(),
      step_type: type,
      step_config: blankConfig(type),
      branches: type === "condition" ? { yes: [], no: [] } : undefined,
    }
    setState((s) => ({ ...s, steps: insertAt(s.steps, parent, index, node) }))
    setExpandedId(node.cid)
  }

  function deleteStepAt(path: StepPath) {
    setState((s) => ({ ...s, steps: removeAt(s.steps, path) }))
  }

  function moveStepAt(path: StepPath, direction: -1 | 1) {
    setState((s) => ({ ...s, steps: moveAt(s.steps, path, direction) }))
  }

  async function save() {
    setSaving(true)
    try {
      const payload = {
        name: state.name || t("untitled"),
        description: state.description || null,
        trigger_type: state.trigger_type,
        trigger_config: state.trigger_config,
        is_active: state.is_active,
        steps: toApiSteps(state.steps),
      }

      const res = isEditing
        ? await fetch(`/api/automations/${initial.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          })
        : await fetch(`/api/automations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          })

      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        // If the server blocked activation with validation issues,
        // surface the first concrete problem so the user can fix it
        // without opening DevTools for the full array.
        const firstIssue: { path?: string; message?: string } | undefined =
          body?.issues?.[0]
        if (firstIssue?.message) {
          toast.error(firstIssue.message, {
            description: firstIssue.path ? `at ${firstIssue.path}` : undefined,
          })
        } else {
          toast.error(body?.error ?? t("toasts.saveFailed"))
        }
        return
      }
      toast.success(isEditing ? t("toasts.saved") : t("toasts.created"))
      if (!isEditing && body?.automation?.id) {
        router.replace(`/automations/${body.automation.id}/edit`)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 flex flex-col bg-background">
      {/* Top bar. At sub-sm widths the "Active" label is hidden and the
          switch moves to the right of the save button, so the name input
          gets maximum width. */}
      <header className="flex flex-shrink-0 items-center gap-2 border-b border-border bg-card/80 px-3 py-3 sm:gap-3 sm:px-4">
        <button
          type="button"
          onClick={() => router.push("/automations")}
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label={t("backToAutomations")}
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <input
          value={state.name}
          onChange={(e) => patchTop("name", e.target.value)}
          placeholder={t("untitled")}
          className="min-w-0 flex-1 rounded-md bg-transparent px-2 py-1 text-sm font-semibold text-foreground placeholder:text-muted-foreground focus:bg-muted focus:outline-none sm:text-base"
        />
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="hidden sm:inline">{t("active")}</span>
          <Switch
            checked={state.is_active}
            onCheckedChange={(v) => patchTop("is_active", !!v)}
            aria-label={t("activeAria")}
          />
        </div>
        <Button
          onClick={save}
          disabled={saving}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {isEditing ? t("save") : t("saveDraft")}
        </Button>
      </header>

      {/* Canvas */}
      <div className="relative flex-1 overflow-y-auto">
        <div className="absolute inset-0 bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] [background-size:20px_20px] pointer-events-none" />
        <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-0 px-4 py-10">
          <ResourcesProvider
            triggerConfig={state.trigger_config}
            triggerType={state.trigger_type}
            automationId={initial?.id}
          >
            <TriggerCard
              type={state.trigger_type}
              config={state.trigger_config}
              onTypeChange={(tVal) => {
                patchTop("trigger_type", tVal)
                // Start a new time-based trigger with a valid schedule.
                if (
                  tVal === "time_based" &&
                  !state.trigger_config?.repeat &&
                  !state.trigger_config?.schedule
                ) {
                  patchTop("trigger_config", defaultSchedule())
                }
              }}
              onConfigChange={(c) => patchTop("trigger_config", c)}
              t={t}
              automationId={initial?.id}
            />
            <StepList
              steps={state.steps}
              basePath={[]}
              scope={{ kind: "root" }}
              expandedId={expandedId}
              setExpandedId={setExpandedId}
              updateStep={updateStep}
              addStepAt={addStepAt}
              deleteStepAt={deleteStepAt}
              moveStepAt={moveStepAt}
            />
          </ResourcesProvider>
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------
// Trigger card
// ------------------------------------------------------------

function TriggerCard({
  type,
  config,
  onTypeChange,
  onConfigChange,
  t,
  automationId,
}: {
  type: AutomationTriggerType
  config: Record<string, unknown>
  onTypeChange: (t: AutomationTriggerType) => void
  onConfigChange: (c: Record<string, unknown>) => void
  t: ReturnType<typeof useTranslations>
  automationId?: string
}) {
  const [open, setOpen] = useState(false)
  const isWebhook = type === "incoming_webhook"

  return (
    // Card width: full on mobile, fixed 320px on sm+. The canvas wrapper
    // (max-w-2xl + px-4) keeps this tidy on tablet/desktop.
    <div className="z-10 w-full max-w-[320px] sm:w-80">
      <div
        className={cn(
          "rounded-lg border border-border border-l-4 bg-card shadow-lg transition-colors",
          isWebhook ? "border-l-emerald-500" : "border-l-blue-500"
        )}
      >
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 px-4 py-3 text-left"
        >
          <div
            className={cn(
              "flex h-8 w-8 items-center justify-center rounded-md",
              isWebhook
                ? "bg-emerald-500/10 text-emerald-400"
                : "bg-blue-500/10 text-blue-400"
            )}
          >
            {isWebhook ? (
              <Webhook className="h-4 w-4" />
            ) : (
              <Zap className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                "text-[11px] uppercase tracking-wide",
                isWebhook ? "text-emerald-400" : "text-blue-300"
              )}
            >
              {t("trigger")}
            </div>
            <div className="truncate text-sm font-medium text-foreground">
              {t(`triggers.${type}.label`)}
            </div>
          </div>
          <ChevronDown
            className={cn(
              "h-4 w-4 text-muted-foreground transition-transform",
              open && "rotate-180"
            )}
          />
        </button>
        {open && (
          <div className="space-y-3 border-t border-border px-4 py-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-muted-foreground">
                {t("triggerType")}
              </label>
              <select
                value={type}
                onChange={(e) => onTypeChange(e.target.value as AutomationTriggerType)}
                className="w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none"
              >
                {TRIGGER_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {t(`triggers.${o.value}.label`)}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(`triggers.${type}.hint`)}
              </p>
            </div>
            {type === "keyword_match" && (
              <KeywordMatchConfig
                config={config as unknown as KeywordMatchTriggerConfig}
                onChange={onConfigChange}
                t={t}
              />
            )}
            {type === "interactive_reply" && (
              <InteractiveReplyConfig config={config} onChange={onConfigChange} t={t} />
            )}
            {type === "tag_added" && (
              <div>
                <label className="mb-1 block text-xs font-medium text-muted-foreground">
                  Tag
                </label>
                <TagSelect
                  value={(config.tag_id as string) ?? ""}
                  onChange={(v) => onConfigChange({ ...config, tag_id: v })}
                  t={t}
                />
              </div>
            )}
            {type === "time_based" && (
              <SchedulePicker
                config={config}
                onChange={onConfigChange}
                renderTagSelect={(value, onChange) => (
                  <TagSelect value={value} onChange={onChange} t={t} />
                )}
              />
            )}
            {type === "incoming_webhook" && (
              <IncomingWebhookConfig
                config={config}
                onChange={onConfigChange}
                automationId={automationId}
              />
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function generateWebhookSecret(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
  let rand = ""
  for (let i = 0; i < 32; i++) {
    rand += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  return `whsec_${rand}`
}

function IncomingWebhookConfig({
  config,
  onChange,
  automationId,
}: {
  config: Record<string, unknown>
  onChange: (c: Record<string, unknown>) => void
  automationId?: string
}) {
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [copiedSecret, setCopiedSecret] = useState(false)
  const [revealed, setRevealed] = useState(false)

  const origin = typeof window !== "undefined" ? window.location.origin : ""
  const webhookUrl = automationId
    ? `${origin}/api/webhooks/incoming/${automationId}`
    : ""

  const secret = (config.secret as string) || ""
  const phonePath = (config.phone_path as string) ?? "phone"
  const namePath = (config.name_path as string) ?? "name"

  useEffect(() => {
    if (!config.secret) {
      onChange({
        ...config,
        secret: generateWebhookSecret(),
        phone_path: config.phone_path ?? "phone",
        name_path: config.name_path ?? "name",
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function copyText(text: string, isUrl: boolean) {
    if (!text) return
    navigator.clipboard.writeText(text)
    if (isUrl) {
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
      toast.success("Webhook URL copied to clipboard")
    } else {
      setCopiedSecret(true)
      setTimeout(() => setCopiedSecret(false), 2000)
      toast.success("Secret key copied to clipboard")
    }
  }

  function handleRegenerateSecret() {
    const newSec = generateWebhookSecret()
    onChange({ ...config, secret: newSec })
    toast.success("New secret generated. Remember to save this workflow!")
  }

  return (
    <div className="space-y-3 pt-1 text-xs">
      {/* Webhook URL */}
      <div>
        <label className="mb-1 block font-medium text-muted-foreground">
          Webhook URL
        </label>
        {webhookUrl ? (
          <div className="flex items-center gap-1.5">
            <Input
              readOnly
              value={webhookUrl}
              className="bg-muted font-mono text-[11px] select-all"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => copyText(webhookUrl, true)}
              className="h-8 px-2 shrink-0"
              title="Copy URL"
            >
              {copiedUrl ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
        ) : (
          <div className="rounded border border-dashed border-emerald-500/40 bg-emerald-500/5 p-2 text-muted-foreground text-[11px]">
            Save this workflow to generate your live unique Webhook URL.
          </div>
        )}
      </div>

      {/* Secret Key */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <label className="font-medium text-muted-foreground">
            Secret Key (Optional)
          </label>
          <button
            type="button"
            onClick={handleRegenerateSecret}
            className="text-[10px] text-muted-foreground hover:text-foreground flex items-center gap-1"
          >
            <RefreshCw className="h-2.5 w-2.5" /> Regenerate
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            readOnly
            type={revealed ? "text" : "password"}
            value={secret}
            className="bg-muted font-mono text-[11px]"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setRevealed((v) => !v)}
            className="h-8 px-2 shrink-0"
            title={revealed ? "Hide" : "Reveal"}
          >
            {revealed ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => copyText(secret, false)}
            className="h-8 px-2 shrink-0"
            title="Copy Secret"
          >
            {copiedSecret ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
      </div>

      {/* Field Mapping */}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="mb-1 block font-medium text-muted-foreground">
            Phone Key Path *
          </label>
          <Input
            placeholder="phone"
            value={phonePath}
            onChange={(e) =>
              onChange({ ...config, phone_path: e.target.value })
            }
            className="bg-muted font-mono text-[11px]"
          />
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            e.g. phone, customer.phone
          </p>
        </div>
        <div>
          <label className="mb-1 block font-medium text-muted-foreground">
            Name Key Path
          </label>
          <Input
            placeholder="name"
            value={namePath}
            onChange={(e) =>
              onChange({ ...config, name_path: e.target.value })
            }
            className="bg-muted font-mono text-[11px]"
          />
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            e.g. name, customer.name
          </p>
        </div>
      </div>

      <div className="rounded-md border border-emerald-500/20 bg-emerald-500/10 p-2 text-[11px] text-emerald-300">
        Send <strong>POST</strong> (JSON, Form-data) or <strong>GET</strong> (Query parameters) to the Webhook URL.
        Secret key is optional since your Webhook URL is already unique and private.
      </div>
    </div>
  )
}

function KeywordMatchConfig({
  config,
  onChange,
  t,
}: {
  config: KeywordMatchTriggerConfig
  onChange: (c: Record<string, unknown>) => void
  t: ReturnType<typeof useTranslations>
}) {
  const keywords = config?.keywords ?? []
  // Keep a local draft string so the comma and trailing space aren't
  // stripped on every keystroke (which made multi-word, comma-separated
  // entry like "SEO, search engine optimization" impossible to type).
  // We only parse into the keywords array on blur, then re-display the
  // cleaned, rejoined form. Seeded once on mount; this component remounts
  // when the trigger type changes, so the seed stays in sync.
  const [draft, setDraft] = useState(keywords.join(", "))

  // Persist the default the <select> displays. The dropdown falls back to
  // "contains" for display, but leaving it untouched would otherwise omit
  // match_type from the saved config — and activation validation then
  // rejected it (trigger.match_type). Seed once on mount; the component
  // remounts when the trigger type changes, matching the keywords draft.
  useEffect(() => {
    if (config?.match_type == null) {
      onChange({ ...config, match_type: "contains" })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function commit() {
    const parsed = draft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    setDraft(parsed.join(", "))
    onChange({ ...config, keywords: parsed })
  }

  return (
    <div className="space-y-2">
      <div>
        <label className="mb-1 block text-xs font-medium text-muted-foreground">
          {t("keywords")}
        </label>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              commit()
            }
          }}
          placeholder={t("keywordsHint")}
          className="bg-muted text-foreground"
        />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-muted-foreground">
          {t("config.matchType")}
        </label>
        <select
          value={config?.match_type ?? "contains"}
          onChange={(e) =>
            onChange({
              ...config,
              match_type: e.target.value as "exact" | "contains" | "word",
            })
          }
          className="w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:outline-none"
        >
          <option value="contains">{t("config.matchContains")}</option>
          <option value="word">{t("config.matchWord")}</option>
          <option value="exact">{t("config.matchExact")}</option>
        </select>
        {/* Only worth explaining for `word` — "contains" and "exact" read
            for themselves, and this is the one that changes which messages
            fire an automation in a way that isn't obvious. */}
        {config?.match_type === "word" && (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("config.matchWordHint")}
          </p>
        )}
      </div>
    </div>
  )
}

function InteractiveReplyConfig({
  config,
  onChange,
  t,
}: {
  config: Record<string, unknown>
  onChange: (c: Record<string, unknown>) => void
  t: ReturnType<typeof useTranslations>
}) {
  const ids = (config?.reply_ids as string[] | undefined) ?? []
  // Same local-draft-then-commit pattern as KeywordMatchConfig so
  // commas + spaces survive keystrokes.
  const [draft, setDraft] = useState(ids.join(", "))

  function commit() {
    const parsed = draft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    setDraft(parsed.join(", "))
    onChange({ ...config, reply_ids: parsed })
  }

  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-muted-foreground">
        {t("replyIds")}
      </label>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            commit()
          }
        }}
        placeholder={t("replyIdsHint")}
        className="bg-muted font-mono text-foreground"
      />
      <p className="mt-1 text-[11px] text-muted-foreground">{t("replyIdsHelp")}</p>
    </div>
  )
}

// ------------------------------------------------------------
// Step list + card + connectors
// ------------------------------------------------------------

interface StepListProps {
  steps: BuilderStep[]
  /**
   * Path of the step that owns this list — `[]` for the root canvas,
   * the condition's own path for a branch column. Combined with
   * `scope` by `childPath` to address each child.
   */
  basePath: StepPath
  /** Which bucket this list reads and writes. */
  scope: ParentScope
  expandedId: string | null
  setExpandedId: (id: string | null) => void
  updateStep: (path: StepPath, updater: (s: BuilderStep) => BuilderStep) => void
  addStepAt: (parent: ParentScope, index: number, type: AutomationStepType) => void
  deleteStepAt: (path: StepPath) => void
  moveStepAt: (path: StepPath, direction: -1 | 1) => void
}

function StepList(props: StepListProps) {
  const { steps, basePath, scope, ...rest } = props

  return (
    <div className="flex w-full flex-col items-center">
      <AddButton onPick={(t) => props.addStepAt(scope, 0, t)} />
      {steps.map((step, idx) => (
        <StepRenderer
          key={step.cid}
          step={step}
          index={idx}
          total={steps.length}
          basePath={basePath}
          scope={scope}
          {...rest}
        />
      ))}
    </div>
  )
}

function StepRenderer({
  step,
  index,
  total,
  scope,
  basePath,
  ...props
}: {
  step: BuilderStep
  index: number
  total: number
  scope: ParentScope
  basePath: StepPath
} & Omit<StepListProps, "steps" | "basePath" | "scope">) {
  const t = useTranslations("Automations.builder")
  const path = childPath(basePath, scope, index)
  const meta = STEP_META[step.step_type]
  const Icon = meta.icon
  const expanded = props.expandedId === step.cid
  const isCondition = step.step_type === "condition"
  const nested = basePath.length > 0
  // Card widths on mobile fill the full canvas column (max-w-2xl px-4
  // still keeps them reasonable). On sm+ fixed widths come back so the
  // flow visual stays recognisable — but only at the top level: a
  // branch column is a fraction of its condition's width, so a 320px
  // card inside one overflowed its own column and dragged the editor's
  // controls out of reach (issue #474). Nested cards fill the column
  // they were given instead.
  //
  // A condition is wider than a plain step because it has to hold two
  // branch columns side by side; 600px (the canvas is max-w-2xl, i.e.
  // 640px of content) leaves each branch ~294px — near enough to the
  // 320px a step gets at the top level for the same editors to fit.
  const width = nested
    ? "w-full"
    : isCondition
      ? "w-full max-w-[600px] sm:w-[600px]"
      : step.step_type === "send_webhook" && expanded
        ? "w-full max-w-[560px] sm:w-[560px]"
        : "w-full max-w-[320px] sm:w-80"

  return (
    <>
      <div className={cn("z-10 flex min-w-0 flex-col", width)}>
        <div
          className={cn(
            "rounded-lg border border-border border-l-4 bg-card shadow-lg",
            meta.border,
          )}
        >
          <button
            type="button"
            onClick={() => props.setExpandedId(expanded ? null : step.cid)}
            className="flex w-full items-center gap-3 px-4 py-3 text-left"
          >
            <GripVertical className="h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden />
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <Icon className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
                {isCondition ? t("kindCondition") : step.step_type === "wait" ? t("kindWait") : t("kindAction")}
              </div>
              <div className="truncate text-sm font-medium text-foreground">{t(`steps.${meta.label}`)}</div>
              <div className="truncate text-[11px] text-muted-foreground">{previewFor(step)}</div>
            </div>
            <ChevronDown
              className={cn("h-4 w-4 text-muted-foreground transition-transform", expanded && "rotate-180")}
            />
          </button>
          {expanded && (
            <div className="border-t border-border px-4 py-3">
              <StepEditor
                step={step}
                onChange={(next) => props.updateStep(path, () => next)}
              />
              <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3">
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === 0}
                    aria-label={t("moveUp")}
                    onClick={() => props.moveStepAt(path, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === total - 1}
                    aria-label={t("moveDown")}
                    onClick={() => props.moveStepAt(path, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => props.deleteStepAt(path)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("delete")}
                </Button>
              </div>
            </div>
          )}
        </div>

        {isCondition && (
          <ConditionBranches step={step} path={path} {...props} />
        )}
      </div>

      {/* A condition branches into Yes/No (rendered above by
          ConditionBranches), so it has no linear "continue" path — adding
          the trailing connector here would produce a spurious third output. */}
      {!isCondition && (
        <AddButton onPick={(t) => props.addStepAt(scope, index + 1, t)} />
      )}
    </>
  )
}

function ConditionBranches({
  step,
  path,
  ...props
}: {
  step: BuilderStep
  /** The condition's OWN path. Children hang off it, one marker each. */
  path: StepPath
} & Omit<StepListProps, "steps" | "basePath" | "scope">) {
  const t = useTranslations("Automations.builder")
  const yes = step.branches?.yes ?? []
  const no = step.branches?.no ?? []
  return (
    // Stack Yes/No vertically until THIS CARD is wide enough for two
    // columns. A viewport breakpoint can't tell: a condition nested in
    // a branch is a fraction of the screen, and `sm:grid-cols-2` split
    // it anyway, leaving two columns too narrow to render a step in.
    <div className="@container mt-3 w-full">
      <div className="grid grid-cols-1 gap-3 @sm:grid-cols-2">
        <BranchColumn label={t("branches.yes")} color="text-primary">
          <StepList
            {...props}
            steps={yes}
            basePath={path}
            scope={{ kind: "branch", parentCid: step.cid, branch: "yes" }}
          />
        </BranchColumn>
        <BranchColumn label={t("branches.no")} color="text-rose-400">
          <StepList
            {...props}
            steps={no}
            basePath={path}
            scope={{ kind: "branch", parentCid: step.cid, branch: "no" }}
          />
        </BranchColumn>
      </div>
    </div>
  )
}

function BranchColumn({
  label,
  color,
  children,
}: {
  label: string
  color: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col items-center">
      <div className={cn("mb-2 text-[11px] font-semibold uppercase", color)}>{label}</div>
      {children}
    </div>
  )
}

function AddButton({ onPick }: { onPick: (t: AutomationStepType) => void }) {
  const t = useTranslations("Automations.builder")
  return (
    <div className="relative flex flex-col items-center">
      <div className="h-4 w-[2px] bg-border" aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger
          className="flex h-8 w-8 items-center justify-center rounded-full border-2 border-dashed border-border bg-background text-muted-foreground transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary data-[popup-open]:border-primary data-[popup-open]:bg-primary/20 data-[popup-open]:text-primary"
          aria-label={t("addStep")}
        >
          <Plus className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-[520px] min-w-60 overflow-y-auto border-border bg-popover"
        >
          {ADDABLE_STEPS.map((tp) => {
            const Icon = STEP_META[tp].icon
            return (
              <DropdownMenuItem key={tp} onClick={() => onPick(tp)}>
                <Icon className="h-4 w-4" />
                <span>{t(`steps.${STEP_META[tp].label}`)}</span>
                {tp === "send_webhook" && (
                  <span className="ml-auto rounded bg-primary/15 px-1.5 py-0.5 text-[9px] font-semibold text-primary">
                    Universal
                  </span>
                )}
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="h-4 w-[2px] bg-border" aria-hidden />
    </div>
  )
}

// ------------------------------------------------------------
// Per-step config editor
// ------------------------------------------------------------

function StepEditor({
  step,
  onChange,
}: {
  step: BuilderStep
  onChange: (s: BuilderStep) => void
}) {
  const t = useTranslations("Automations.builder")
  const cfg = step.step_config
  const set = (patch: Record<string, unknown>) =>
    onChange({ ...step, step_config: { ...cfg, ...patch } })

  switch (step.step_type) {
    case "send_message":
      return (
        <FieldBlock label={t("config.messageText")}>
          <Textarea
            value={(cfg.text as string) ?? ""}
            onChange={(e) => set({ text: e.target.value })}
            placeholder={t("config.placeholderMessageText")}
            className="min-h-24 bg-muted text-foreground"
          />
        </FieldBlock>
      )
    case "send_buttons":
    case "send_list":
      // The whole step_config IS the interactive payload; the shared
      // builder edits it in place (and enforces Meta's limits + preview).
      return (
        <InteractiveBuilder
          value={asInteractive(cfg)}
          onChange={(payload) =>
            onChange({ ...step, step_config: toStepConfig(payload) })
          }
        />
      )
    case "send_template":
      return (
        <SendTemplateFields
          templateName={(cfg.template_name as string) ?? ""}
          language={(cfg.language as string) ?? ""}
          variables={(cfg.variables as Record<string, string>) ?? {}}
          headerMediaUrl={(cfg.header_media_url as string) ?? ""}
          onChange={(patch) => set(patch)}
          t={t}
        />
      )
    case "add_tag":
    case "remove_tag":
      return (
        <FieldBlock label={t("config.tagLabel")}>
          <TagSelect
            value={(cfg.tag_id as string) ?? ""}
            onChange={(v) => set({ tag_id: v })}
            t={t}
          />
        </FieldBlock>
      )
    case "assign_conversation":
      return (
        <>
          <FieldBlock label={t("config.modeLabel")}>
            <select
              value={(cfg.mode as string) ?? "round_robin"}
              onChange={(e) => set({ mode: e.target.value })}
              className="w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground"
            >
              <option value="round_robin">{t("config.modes.round_robin")}</option>
              <option value="specific">{t("config.modes.specific")}</option>
            </select>
          </FieldBlock>
          {cfg.mode === "specific" && (
            <FieldBlock label={t("config.agentLabel")}>
              <AgentSelect
                value={(cfg.agent_id as string) ?? ""}
                onChange={(v) => set({ agent_id: v })}
                t={t}
              />
            </FieldBlock>
          )}
        </>
      )
    case "update_contact_field":
      return (
        <>
          <FieldBlock label={t("config.fieldLabel")}>
            <ContactFieldSelect
              value={(cfg.field as string) ?? "name"}
              onChange={(v) => set({ field: v })}
              t={t}
            />
          </FieldBlock>
          <FieldBlock label={t("config.valueLabel")}>
            <Input
              value={(cfg.value as string) ?? ""}
              onChange={(e) => set({ value: e.target.value })}
              placeholder={t.raw("config.placeholderValue")}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
        </>
      )
    case "create_deal":
      return (
        <>
          <DealPipelineFields
            pipelineId={(cfg.pipeline_id as string) ?? ""}
            stageId={(cfg.stage_id as string) ?? ""}
            onChange={(patch) => set(patch)}
            t={t}
          />
          <FieldBlock label={t("config.titleLabel")}>
            <Input
              value={(cfg.title as string) ?? ""}
              onChange={(e) => set({ title: e.target.value })}
              placeholder="e.g. {{name}} (Leave blank for clean customer name)"
              className="bg-muted text-foreground"
            />
            <p className="mt-1 text-[11px] text-muted-foreground">
              Deal Title (e.g. &#123;&#123;name&#125;&#125;). Service, City, and Message are automatically saved into separate dedicated boxes.
            </p>
          </FieldBlock>
          <FieldBlock label={t("config.valueLabel")}>
            <Input
              type="number"
              value={(cfg.value as number) ?? 0}
              onChange={(e) => set({ value: Number(e.target.value) })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
        </>
      )
    case "wait":
      return (
        <div className="grid grid-cols-2 gap-2">
          <FieldBlock label={t("config.amountLabel")}>
            <Input
              type="number"
              min={1}
              value={(cfg.amount as number) ?? 1}
              onChange={(e) => set({ amount: Math.max(1, Number(e.target.value)) })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t("config.unitLabel")}>
            <select
              value={(cfg.unit as string) ?? "hours"}
              onChange={(e) => set({ unit: e.target.value })}
              className="w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground"
            >
              <option value="minutes">{t("config.units.minutes")}</option>
              <option value="hours">{t("config.units.hours")}</option>
              <option value="days">{t("config.units.days")}</option>
            </select>
          </FieldBlock>
        </div>
      )
    case "condition":
      return (
        <>
          <FieldBlock label={t("config.subjectLabel")}>
            <select
              value={(cfg.subject as string) ?? "tag_presence"}
              onChange={(e) => set({ subject: e.target.value })}
              className="w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground"
            >
              <option value="tag_presence">{t("config.subjects.tag_presence")}</option>
              <option value="contact_field">{t("config.subjects.contact_field")}</option>
              <option value="message_content">{t("config.subjects.message_content")}</option>
              <option value="time_of_day">{t("config.subjects.time_of_day")}</option>
            </select>
          </FieldBlock>
          <FieldBlock
            label={
              (cfg.subject ?? "tag_presence") === "tag_presence"
                ? t("config.tagLabel")
                : t("config.operandLabel")
            }
          >
            {(cfg.subject ?? "tag_presence") === "tag_presence" ? (
              <TagSelect
                value={(cfg.operand as string) ?? ""}
                onChange={(v) => set({ operand: v })}
                t={t}
              />
            ) : (
              <Input
                placeholder={
                  cfg.subject === "time_of_day"
                    ? t("config.placeholderTime")
                    : cfg.subject === "contact_field"
                    ? t("config.placeholderContact")
                    : ""
                }
                value={(cfg.operand as string) ?? ""}
                onChange={(e) => set({ operand: e.target.value })}
                className="bg-muted text-foreground"
              />
            )}
          </FieldBlock>
          {(cfg.subject === "contact_field" || cfg.subject === "message_content") && (
            <FieldBlock label={t("config.valueLabel")}>
              <Input
                value={(cfg.value as string) ?? ""}
                onChange={(e) => set({ value: e.target.value })}
                className="bg-muted text-foreground"
              />
            </FieldBlock>
          )}
        </>
      )
    case "send_webhook":
      return (
        <UniversalWebhookStepEditor
          cfg={cfg}
          onChange={(patch) => set(patch)}
          t={t}
        />
      )
    case "close_conversation":
      return (
        <p className="text-xs text-muted-foreground">
          {t("config.closeConversationHint", { defaultValue: "Sets the conversation status to \"closed\". No configuration needed." })}
        </p>
      )
    default:
      return null
  }
}

const UNIVERSAL_VARIABLES: Array<{ label: string; token: string; group: string }> = [
  { label: "Contact Name", token: "{{contact.name}}", group: "Contact" },
  { label: "Contact Phone", token: "{{contact.phone}}", group: "Contact" },
  { label: "Contact Email", token: "{{contact.email}}", group: "Contact" },
  { label: "Contact Company", token: "{{contact.company}}", group: "Contact" },
  { label: "Contact ID", token: "{{contact.id}}", group: "Contact" },
  { label: "Incoming Message Text", token: "{{message.text}}", group: "Message" },
  { label: "Conversation ID", token: "{{conversation.id}}", group: "Message" },
  { label: "Lead Service / Product", token: "{{service}}", group: "Lead" },
  { label: "Lead City / Location", token: "{{city}}", group: "Lead" },
  { label: "Lead Extra Message", token: "{{extra_message}}", group: "Lead" },
  { label: "Webhook Amount", token: "{{webhook.amount}}", group: "Webhook" },
  { label: "Webhook Order ID", token: "{{webhook.order.id}}", group: "Webhook" },
  { label: "Webhook Payment ID", token: "{{webhook.payment.id}}", group: "Webhook" },
  { label: "Webhook Course / Title", token: "{{webhook.course}}", group: "Webhook" },
]

const JSON_PRESETS: Record<string, { label: string; body: string }> = {
  crm_lead: {
    label: "CRM / Zapier / Make Lead",
    body: JSON.stringify(
      {
        event: "whatsapp_lead_captured",
        name: "{{contact.name}}",
        phone: "{{contact.phone}}",
        email: "{{contact.email}}",
        service: "{{service}}",
        city: "{{city}}",
        message: "{{message.text}}",
        source: "WhatsApp Bot",
      },
      null,
      2
    ),
  },
  order_payment: {
    label: "Order / Payment Sync",
    body: JSON.stringify(
      {
        event: "payment_notification",
        customer_name: "{{contact.name}}",
        customer_phone: "{{contact.phone}}",
        customer_email: "{{contact.email}}",
        amount: "{{webhook.amount}}",
        order_id: "{{webhook.order.id}}",
        payment_id: "{{webhook.payment.id}}",
        course: "{{webhook.course}}",
      },
      null,
      2
    ),
  },
  bot_event: {
    label: "WhatsApp Bot Reply Event",
    body: JSON.stringify(
      {
        contact_id: "{{contact.id}}",
        conversation_id: "{{conversation.id}}",
        phone: "{{contact.phone}}",
        name: "{{contact.name}}",
        last_message: "{{message.text}}",
      },
      null,
      2
    ),
  },
}

function UniversalVarInsertMenu({
  onSelect,
  webhookFields = [],
}: {
  onSelect: (token: string) => void
  webhookFields?: string[]
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDocClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener("mousedown", onDocClick)
    return () => document.removeEventListener("mousedown", onDocClick)
  }, [open])

  const extraWebhookVars = useMemo(() => {
    return webhookFields
      .map((f) => (f.startsWith("webhook.") ? f : `webhook.${f}`))
      .filter((f) => !UNIVERSAL_VARIABLES.some((u) => u.token === `{{${f}}}`))
      .slice(0, 25)
  }, [webhookFields])

  return (
    <div className="relative inline-block" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 rounded border border-border bg-muted px-2 py-1 text-[10px] font-medium text-foreground hover:border-primary/50 hover:bg-primary/10 hover:text-primary transition-colors"
      >
        <span>+ &#123;&#123;Variable&#125;&#125;</span>
        <ChevronDown className="h-2.5 w-2.5" />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 max-h-64 w-64 overflow-y-auto rounded-md border border-border bg-popover p-1.5 shadow-xl">
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Contact &amp; Message Variables
          </div>
          {UNIVERSAL_VARIABLES.map((v) => (
            <button
              key={v.token}
              type="button"
              onClick={() => {
                onSelect(v.token)
                setOpen(false)
              }}
              className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-[11px] hover:bg-primary/10 hover:text-primary"
            >
              <span className="truncate font-medium">{v.label}</span>
              <code className="ml-2 shrink-0 text-[10px] text-muted-foreground">{v.token}</code>
            </button>
          ))}
          {extraWebhookVars.length > 0 && (
            <>
              <div className="mt-1 border-t border-border/60 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-500">
                Detected Webhook Fields
              </div>
              {extraWebhookVars.map((wf) => (
                <button
                  key={wf}
                  type="button"
                  onClick={() => {
                    onSelect(`{{${wf}}}`)
                    setOpen(false)
                  }}
                  className="flex w-full items-center justify-between rounded px-2 py-1 text-left font-mono text-[10px] hover:bg-primary/10 hover:text-primary"
                >
                  <span className="truncate">{`{{${wf}}}`}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function UniversalWebhookStepEditor({
  cfg,
  onChange,
  t,
}: {
  cfg: Record<string, unknown>
  onChange: (patch: Record<string, unknown>) => void
  t: ReturnType<typeof useTranslations>
}) {
  const { webhookFields = [], samplePayload } = useResources()
  const [activeTab, setActiveTab] = useState<"payload" | "auth" | "response" | "test">("payload")
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    status: number
    statusText: string
    durationMs: number
    requestUrl?: string
    requestMethod?: string
    requestBody?: string | null
    responseBody?: string
    mappedVariables?: Record<string, string>
    error?: string
  } | null>(null)

  const url = (cfg.url as string) ?? ""
  const method = ((cfg.method as string) || "POST").toUpperCase()
  const payloadMode =
    (cfg.payload_mode as "auto" | "key_value" | "json" | "form") ||
    (cfg.body_template && String(cfg.body_template).trim().length > 0 ? "json" : "auto")
  const includeSystemPayload = (cfg.include_system_payload as boolean) ?? true
  const authType = (cfg.auth_type as "none" | "bearer" | "api_key" | "basic" | "hmac_sha256") || "none"
  const bodyTemplate = (cfg.body_template as string) ?? ""
  const timeoutMs = (cfg.timeout_ms as number) ?? 10000
  const retryCount = (cfg.retry_count as number) ?? 1
  const continueOnError = (cfg.continue_on_error as boolean) ?? false

  const bodyFields = useMemo<Array<{ key: string; value: string }>>(() => {
    if (Array.isArray(cfg.body_fields)) {
      return cfg.body_fields as Array<{ key: string; value: string }>
    }
    return [
      { key: "name", value: "{{contact.name}}" },
      { key: "phone", value: "{{contact.phone}}" },
      { key: "message", value: "{{message.text}}" },
    ]
  }, [cfg.body_fields])

  const headerItems = useMemo<Array<{ key: string; value: string }>>(() => {
    if (Array.isArray(cfg.header_items)) {
      return cfg.header_items as Array<{ key: string; value: string }>
    }
    if (cfg.headers && typeof cfg.headers === "object") {
      return Object.entries(cfg.headers as Record<string, string>).map(([k, v]) => ({
        key: k,
        value: String(v ?? ""),
      }))
    }
    return []
  }, [cfg.header_items, cfg.headers])

  const queryParams = useMemo<Array<{ key: string; value: string }>>(() => {
    if (Array.isArray(cfg.query_params)) {
      return cfg.query_params as Array<{ key: string; value: string }>
    }
    return []
  }, [cfg.query_params])

  const responseMappings = useMemo<Array<{ response_path: string; variable_name: string }>>(() => {
    if (Array.isArray(cfg.response_mappings)) {
      return cfg.response_mappings as Array<{ response_path: string; variable_name: string }>
    }
    return []
  }, [cfg.response_mappings])

  const updateBodyField = (idx: number, patch: Partial<{ key: string; value: string }>) => {
    const next = bodyFields.map((item, i) => (i === idx ? { ...item, ...patch } : item))
    onChange({ body_fields: next })
  }

  const addBodyField = () => {
    onChange({ body_fields: [...bodyFields, { key: "", value: "" }] })
  }

  const removeBodyField = (idx: number) => {
    onChange({ body_fields: bodyFields.filter((_, i) => i !== idx) })
  }

  const syncHeaders = (nextItems: Array<{ key: string; value: string }>) => {
    const record: Record<string, string> = {}
    for (const item of nextItems) {
      if (item.key.trim()) record[item.key.trim()] = item.value
    }
    onChange({ header_items: nextItems, headers: record })
  }

  const handleRunTest = async () => {
    if (!url.trim()) {
      toast.error("Please enter a valid Webhook Endpoint URL first")
      return
    }
    setTesting(true)
    setActiveTab("test")
    try {
      const res = await fetch("/api/automations/test-webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          step_config: cfg,
          sample_payload: samplePayload,
        }),
      })
      const data = await res.json()
      setTestResult(data)
      if (data.ok) {
        toast.success(`Webhook test succeeded (${data.status} in ${data.durationMs}ms)`)
      } else {
        toast.error(data.error || `Webhook returned HTTP ${data.status}`)
      }
    } catch (e: any) {
      toast.error(e?.message || "Failed to test webhook")
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="space-y-3 text-xs">
      {/* Header Banner */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/25 bg-primary/5 px-2.5 py-2">
        <div className="flex items-center gap-2">
          <Webhook className="h-4 w-4 text-primary shrink-0" />
          <div>
            <div className="font-semibold text-foreground text-xs">
              Universal Outbound Webhook Integration
            </div>
            <div className="text-[10px] text-muted-foreground">
              Connect Zapier, Make, Pabbly, n8n, Google Sheets, CRM &amp; custom REST APIs
            </div>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={testing || !url.trim()}
          onClick={handleRunTest}
          className="h-7 px-2.5 text-[11px] border-primary/40 text-primary hover:bg-primary/10"
        >
          {testing ? (
            <>
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              Testing...
            </>
          ) : (
            <>
              <Zap className="mr-1 h-3 w-3" />
              Test Webhook
            </>
          )}
        </Button>
      </div>

      {/* HTTP Method + Endpoint URL */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <label className="font-medium text-muted-foreground">
            {t("config.urlLabel")} *
          </label>
          <UniversalVarInsertMenu
            webhookFields={webhookFields}
            onSelect={(token) => onChange({ url: `${url}${token}` })}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <select
            value={method}
            onChange={(e) => onChange({ method: e.target.value })}
            aria-label="HTTP Method"
            className="h-9 w-24 shrink-0 rounded-md border border-border bg-muted px-2 font-mono text-xs font-semibold text-primary focus:border-primary focus:outline-none"
          >
            <option value="POST">POST</option>
            <option value="GET">GET</option>
            <option value="PUT">PUT</option>
            <option value="PATCH">PATCH</option>
            <option value="DELETE">DELETE</option>
          </select>
          <Input
            aria-label={t("config.urlLabel")}
            value={url}
            onChange={(e) => onChange({ url: e.target.value })}
            placeholder="https://hooks.zapier.com/hooks/catch/... or https://api.yourdomain.com/webhook"
            className="bg-muted font-mono text-xs text-foreground"
          />
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="grid grid-cols-4 gap-1 rounded-md border border-border bg-muted/50 p-1">
        {(
          [
            { id: "payload", label: "Payload & Data" },
            { id: "auth", label: "Auth & Headers" },
            { id: "response", label: "Response & Retry" },
            { id: "test", label: "Live Test" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={cn(
              "rounded px-2 py-1 text-[11px] font-medium transition-colors",
              activeTab === tab.id
                ? "bg-card text-primary shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: PAYLOAD & DATA */}
      {activeTab === "payload" && (
        <div className="space-y-3 rounded-md border border-border/70 bg-muted/20 p-2.5">
          <div>
            <label className="mb-1 block font-medium text-muted-foreground">
              Payload Format Mode
            </label>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {(
                [
                  { id: "auto", title: "Smart Auto JSON", desc: "Full contact + custom fields" },
                  { id: "key_value", title: "Key-Value Builder", desc: "Visual field mapper" },
                  { id: "json", title: "Custom JSON", desc: "Raw JSON template" },
                  { id: "form", title: "Form Data", desc: "x-www-form-urlencoded" },
                ] as const
              ).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() =>
                    onChange({
                      payload_mode: mode.id,
                      content_type:
                        mode.id === "form"
                          ? "application/x-www-form-urlencoded"
                          : "application/json",
                    })
                  }
                  className={cn(
                    "flex flex-col items-start rounded-md border p-2 text-left transition-colors",
                    payloadMode === mode.id
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-card text-muted-foreground hover:border-border/80 hover:text-foreground"
                  )}
                >
                  <span className="font-semibold text-[11px]">{mode.title}</span>
                  <span className="text-[9px] opacity-80">{mode.desc}</span>
                </button>
              ))}
            </div>
          </div>

          {method === "GET" || method === "DELETE" ? (
            <div className="rounded border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-300">
              <strong>{method}</strong> requests do not send a body payload. Use the{" "}
              <strong>Auth &amp; Headers</strong> tab to add URL Query Parameters if needed.
            </div>
          ) : payloadMode === "json" ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <label className="font-medium text-muted-foreground">
                  {t("config.bodyTemplateLabel")}
                </label>
                <div className="flex items-center gap-1">
                  <select
                    value=""
                    onChange={(e) => {
                      const preset = JSON_PRESETS[e.target.value]
                      if (preset) onChange({ body_template: preset.body, payload_mode: "json" })
                    }}
                    className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-foreground"
                  >
                    <option value="">Load Preset JSON...</option>
                    {Object.entries(JSON_PRESETS).map(([k, p]) => (
                      <option key={k} value={k}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  <UniversalVarInsertMenu
                    webhookFields={webhookFields}
                    onSelect={(token) =>
                      onChange({
                        body_template: bodyTemplate ? `${bodyTemplate}${token}` : token,
                        payload_mode: "json",
                      })
                    }
                  />
                </div>
              </div>
              <Textarea
                aria-label={t("config.bodyTemplateLabel")}
                value={bodyTemplate}
                onChange={(e) => onChange({ body_template: e.target.value, payload_mode: "json" })}
                placeholder='{"name": "{{contact.name}}", "phone": "{{contact.phone}}", "message": "{{message.text}}"}'
                className="min-h-32 bg-muted font-mono text-xs text-foreground"
              />
            </div>
          ) : (
            <div className="space-y-2">
              {payloadMode === "auto" && (
                <div className="rounded border border-emerald-500/25 bg-emerald-500/5 p-2 text-[10px] text-muted-foreground">
                  <strong className="text-emerald-400">Smart Auto Payload:</strong> Automatically sends{" "}
                  <code>contact</code> (name, phone, email, company, custom_fields),{" "}
                  <code>message</code>, <code>lead</code> (service, city, summary),{" "}
                  <code>conversation</code>, and <code>variables</code> — plus any custom fields mapped below.
                </div>
              )}

              {payloadMode === "key_value" && (
                <div className="flex items-center justify-between rounded border border-border bg-card px-2.5 py-1.5">
                  <span className="text-[11px] text-muted-foreground">
                    Also include full contact &amp; lead metadata object
                  </span>
                  <Switch
                    checked={includeSystemPayload}
                    onCheckedChange={(checked) => onChange({ include_system_payload: checked })}
                  />
                </div>
              )}

              <div className="flex items-center justify-between">
                <label className="font-medium text-muted-foreground">
                  {payloadMode === "form"
                    ? "Form Fields (application/x-www-form-urlencoded)"
                    : "Mapped Payload Fields (Key → Value / Variable)"}
                </label>
                <button
                  type="button"
                  onClick={addBodyField}
                  className="inline-flex items-center gap-1 rounded bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/25"
                >
                  <Plus className="h-3 w-3" /> Add Field
                </button>
              </div>

              <div className="space-y-1.5">
                {bodyFields.map((field, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <Input
                      value={field.key}
                      onChange={(e) => updateBodyField(idx, { key: e.target.value })}
                      placeholder="key (e.g. customer_phone)"
                      className="h-8 w-2/5 bg-muted font-mono text-[11px]"
                    />
                    <Input
                      value={field.value}
                      onChange={(e) => updateBodyField(idx, { value: e.target.value })}
                      placeholder="{{contact.phone}} or static value"
                      className="h-8 flex-1 bg-muted font-mono text-[11px]"
                    />
                    <UniversalVarInsertMenu
                      webhookFields={webhookFields}
                      onSelect={(token) => updateBodyField(idx, { value: token })}
                    />
                    <button
                      type="button"
                      onClick={() => removeBodyField(idx)}
                      className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                      title="Remove field"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {/* Legacy/Quick Raw JSON fallback disclosure */}
              <details className="pt-1">
                <summary className="cursor-pointer text-[10px] text-muted-foreground hover:text-foreground">
                  {t("config.bodyTemplateLabel")} (Optional raw JSON override)
                </summary>
                <div className="mt-1.5">
                  <Textarea
                    aria-label={t("config.bodyTemplateLabel")}
                    value={bodyTemplate}
                    onChange={(e) =>
                      onChange({
                        body_template: e.target.value,
                        ...(e.target.value.trim() ? { payload_mode: "json" } : {}),
                      })
                    }
                    placeholder='{"name": "{{contact.name}}", "phone": "{{contact.phone}}"}'
                    className="min-h-20 bg-muted font-mono text-xs text-foreground"
                  />
                </div>
              </details>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: AUTH & HEADERS */}
      {activeTab === "auth" && (
        <div className="space-y-3 rounded-md border border-border/70 bg-muted/20 p-2.5">
          <div>
            <label className="mb-1 block font-medium text-muted-foreground">
              Authentication Type
            </label>
            <select
              value={authType}
              onChange={(e) => onChange({ auth_type: e.target.value })}
              className={SELECT_CLASS}
            >
              <option value="none">No Authentication</option>
              <option value="bearer">Bearer Token (Authorization: Bearer ...)</option>
              <option value="api_key">API Key Header (e.g. X-API-Key)</option>
              <option value="basic">Basic Auth (Username &amp; Password)</option>
              <option value="hmac_sha256">HMAC-SHA256 Webhook Signature</option>
            </select>
          </div>

          {authType === "bearer" && (
            <div>
              <label className="mb-1 block font-medium text-muted-foreground">
                Bearer Token
              </label>
              <Input
                type="password"
                value={(cfg.auth_token as string) ?? ""}
                onChange={(e) => onChange({ auth_token: e.target.value })}
                placeholder="eyJhbGciOiJIUzI1NiIs..."
                className="bg-muted font-mono text-xs"
              />
            </div>
          )}

          {authType === "api_key" && (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-medium text-muted-foreground">
                  Header Name
                </label>
                <Input
                  value={(cfg.api_key_header as string) ?? "X-API-Key"}
                  onChange={(e) => onChange({ api_key_header: e.target.value })}
                  placeholder="X-API-Key"
                  className="bg-muted font-mono text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-muted-foreground">
                  API Key Value
                </label>
                <Input
                  type="password"
                  value={(cfg.api_key_value as string) ?? ""}
                  onChange={(e) => onChange({ api_key_value: e.target.value })}
                  placeholder="sk_live_..."
                  className="bg-muted font-mono text-xs"
                />
              </div>
            </div>
          )}

          {authType === "basic" && (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-medium text-muted-foreground">
                  Username
                </label>
                <Input
                  value={(cfg.basic_username as string) ?? ""}
                  onChange={(e) => onChange({ basic_username: e.target.value })}
                  placeholder="username"
                  className="bg-muted text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-muted-foreground">
                  Password
                </label>
                <Input
                  type="password"
                  value={(cfg.basic_password as string) ?? ""}
                  onChange={(e) => onChange({ basic_password: e.target.value })}
                  placeholder="••••••••"
                  className="bg-muted text-xs"
                />
              </div>
            </div>
          )}

          {authType === "hmac_sha256" && (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-medium text-muted-foreground">
                  Signature Header
                </label>
                <Input
                  value={(cfg.hmac_header as string) ?? "X-Webhook-Signature"}
                  onChange={(e) => onChange({ hmac_header: e.target.value })}
                  placeholder="X-Webhook-Signature"
                  className="bg-muted font-mono text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-muted-foreground">
                  Signing Secret
                </label>
                <Input
                  type="password"
                  value={(cfg.hmac_secret as string) ?? ""}
                  onChange={(e) => onChange({ hmac_secret: e.target.value })}
                  placeholder="whsec_..."
                  className="bg-muted font-mono text-xs"
                />
              </div>
            </div>
          )}

          {/* Custom HTTP Headers */}
          <div className="border-t border-border/60 pt-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <label className="font-medium text-muted-foreground">
                Custom HTTP Headers
              </label>
              <button
                type="button"
                onClick={() => syncHeaders([...headerItems, { key: "", value: "" }])}
                className="inline-flex items-center gap-1 rounded bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/25"
              >
                <Plus className="h-3 w-3" /> Add Header
              </button>
            </div>
            {headerItems.length === 0 ? (
              <p className="text-[10px] text-muted-foreground">
                No custom headers configured. Default <code>Content-Type</code> is sent automatically.
              </p>
            ) : (
              <div className="space-y-1.5">
                {headerItems.map((h, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <Input
                      value={h.key}
                      onChange={(e) => {
                        const next = headerItems.map((item, i) =>
                          i === idx ? { ...item, key: e.target.value } : item
                        )
                        syncHeaders(next)
                      }}
                      placeholder="Header-Name"
                      className="h-7 w-2/5 bg-muted font-mono text-[11px]"
                    />
                    <Input
                      value={h.value}
                      onChange={(e) => {
                        const next = headerItems.map((item, i) =>
                          i === idx ? { ...item, value: e.target.value } : item
                        )
                        syncHeaders(next)
                      }}
                      placeholder="Header value"
                      className="h-7 flex-1 bg-muted font-mono text-[11px]"
                    />
                    <button
                      type="button"
                      onClick={() => syncHeaders(headerItems.filter((_, i) => i !== idx))}
                      className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* URL Query Params */}
          <div className="border-t border-border/60 pt-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <label className="font-medium text-muted-foreground">
                URL Query Parameters
              </label>
              <button
                type="button"
                onClick={() => onChange({ query_params: [...queryParams, { key: "", value: "" }] })}
                className="inline-flex items-center gap-1 rounded bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/25"
              >
                <Plus className="h-3 w-3" /> Add Query Param
              </button>
            </div>
            {queryParams.length === 0 ? (
              <p className="text-[10px] text-muted-foreground">
                Optional query parameters appended to the Webhook URL (e.g. <code>?source=whatsapp</code>).
              </p>
            ) : (
              <div className="space-y-1.5">
                {queryParams.map((qp, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <Input
                      value={qp.key}
                      onChange={(e) => {
                        const next = queryParams.map((item, i) =>
                          i === idx ? { ...item, key: e.target.value } : item
                        )
                        onChange({ query_params: next })
                      }}
                      placeholder="param_name"
                      className="h-7 w-2/5 bg-muted font-mono text-[11px]"
                    />
                    <Input
                      value={qp.value}
                      onChange={(e) => {
                        const next = queryParams.map((item, i) =>
                          i === idx ? { ...item, value: e.target.value } : item
                        )
                        onChange({ query_params: next })
                      }}
                      placeholder="{{contact.phone}}"
                      className="h-7 flex-1 bg-muted font-mono text-[11px]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        onChange({ query_params: queryParams.filter((_, i) => i !== idx) })
                      }
                      className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: RESPONSE & RETRY */}
      {activeTab === "response" && (
        <div className="space-y-3 rounded-md border border-border/70 bg-muted/20 p-2.5">
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <div>
                <label className="block font-medium text-foreground">
                  Capture Webhook Response into Variables
                </label>
                <p className="text-[10px] text-muted-foreground">
                  Extract values from JSON response to use in next steps as <code>&#123;&#123;vars.variable_name&#125;&#125;</code>
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  onChange({
                    response_mappings: [
                      ...responseMappings,
                      { response_path: "", variable_name: "" },
                    ],
                  })
                }
                className="inline-flex items-center gap-1 rounded bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/25"
              >
                <Plus className="h-3 w-3" /> Add Mapping
              </button>
            </div>

            {responseMappings.length > 0 && (
              <div className="space-y-1.5 pt-1">
                {responseMappings.map((rm, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <Input
                      value={rm.response_path}
                      onChange={(e) => {
                        const next = responseMappings.map((item, i) =>
                          i === idx ? { ...item, response_path: e.target.value } : item
                        )
                        onChange({ response_mappings: next })
                      }}
                      placeholder="JSON path (e.g. data.lead_id)"
                      className="h-7 flex-1 bg-muted font-mono text-[11px]"
                    />
                    <span className="text-muted-foreground">→</span>
                    <Input
                      value={rm.variable_name}
                      onChange={(e) => {
                        const next = responseMappings.map((item, i) =>
                          i === idx ? { ...item, variable_name: e.target.value } : item
                        )
                        onChange({ response_mappings: next })
                      }}
                      placeholder="var name (e.g. lead_id)"
                      className="h-7 flex-1 bg-muted font-mono text-[11px]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        onChange({
                          response_mappings: responseMappings.filter((_, i) => i !== idx),
                        })
                      }
                      className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 border-t border-border/60 pt-2.5">
            <div>
              <label className="mb-1 block font-medium text-muted-foreground">
                Request Timeout
              </label>
              <select
                value={timeoutMs}
                onChange={(e) => onChange({ timeout_ms: Number(e.target.value) })}
                className={SELECT_CLASS}
              >
                <option value={5000}>5 seconds</option>
                <option value={10000}>10 seconds (Default)</option>
                <option value={15000}>15 seconds</option>
                <option value={30000}>30 seconds</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-medium text-muted-foreground">
                Auto-Retry on Failure
              </label>
              <select
                value={retryCount}
                onChange={(e) => onChange({ retry_count: Number(e.target.value) })}
                className={SELECT_CLASS}
              >
                <option value={0}>No retries (0)</option>
                <option value={1}>1 retry</option>
                <option value={2}>2 retries</option>
                <option value={3}>3 retries</option>
              </select>
            </div>
          </div>

          <div className="flex items-center justify-between rounded border border-border bg-card px-2.5 py-2">
            <div>
              <div className="font-medium text-foreground text-[11px]">
                Continue workflow even if webhook fails
              </div>
              <div className="text-[10px] text-muted-foreground">
                Prevents external API downtime from stopping subsequent WhatsApp steps
              </div>
            </div>
            <Switch
              checked={continueOnError}
              onCheckedChange={(checked) => onChange({ continue_on_error: checked })}
            />
          </div>
        </div>
      )}

      {/* TAB 4: LIVE TEST CONSOLE */}
      {activeTab === "test" && (
        <div className="space-y-2.5 rounded-md border border-border/70 bg-muted/20 p-2.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-muted-foreground">
              Send a real test request with sample contact &amp; lead data
            </span>
            <Button
              type="button"
              size="sm"
              disabled={testing || !url.trim()}
              onClick={handleRunTest}
              className="h-7 px-3 text-xs"
            >
              {testing ? (
                <>
                  <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                  Sending...
                </>
              ) : (
                <>
                  <Zap className="mr-1.5 h-3 w-3" />
                  Send Test Request
                </>
              )}
            </Button>
          </div>

          {testResult && (
            <div className="space-y-2 rounded border border-border bg-card p-2.5 font-mono text-[11px]">
              <div className="flex items-center justify-between border-b border-border/60 pb-1.5">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[10px] font-bold",
                      testResult.ok
                        ? "bg-emerald-500/15 text-emerald-400"
                        : "bg-rose-500/15 text-rose-400"
                    )}
                  >
                    {testResult.status
                      ? `HTTP ${testResult.status} ${testResult.statusText || ""}`
                      : "FAILED"}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    {testResult.durationMs}ms
                  </span>
                </div>
                <span className="truncate text-[10px] text-muted-foreground max-w-[240px]">
                  {testResult.requestMethod} {testResult.requestUrl}
                </span>
              </div>

              {testResult.error && (
                <div className="rounded bg-rose-500/10 p-1.5 text-rose-400">
                  {testResult.error}
                </div>
              )}

              {testResult.mappedVariables &&
                Object.keys(testResult.mappedVariables).length > 0 && (
                  <div>
                    <div className="mb-1 text-[10px] font-sans font-semibold text-emerald-400">
                      Captured Variables:
                    </div>
                    <pre className="overflow-x-auto rounded bg-muted p-1.5 text-[10px]">
                      {JSON.stringify(testResult.mappedVariables, null, 2)}
                    </pre>
                  </div>
                )}

              {testResult.requestBody && (
                <details>
                  <summary className="cursor-pointer font-sans text-[10px] text-muted-foreground hover:text-foreground">
                    Sent Request Payload
                  </summary>
                  <pre className="mt-1 max-h-36 overflow-auto rounded bg-muted p-1.5 text-[10px]">
                    {testResult.requestBody}
                  </pre>
                </details>
              )}

              <div>
                <div className="mb-1 font-sans text-[10px] text-muted-foreground">
                  Response Body:
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-muted p-1.5 text-[10px] text-foreground">
                  {testResult.responseBody || "(empty response body)"}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function FieldBlock({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="mb-2 last:mb-0">
      <label className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  )
}

function previewFor(step: BuilderStep): string {
  switch (step.step_type) {
    case "send_message":
      return (step.step_config.text as string) || "no text yet"
    case "send_buttons":
    case "send_list":
      return interactivePayloadPreviewText(asInteractive(step.step_config)) || "no body yet"
    case "send_template":
      return (step.step_config.template_name as string) || "pick a template"
    case "wait":
      return `${step.step_config.amount ?? "?"} ${step.step_config.unit ?? ""}`
    case "condition":
      return `when ${step.step_config.subject ?? "?"}`
    case "send_webhook": {
      const m = ((step.step_config.method as string) || "POST").toUpperCase()
      const u = (step.step_config.url as string) || ""
      return u ? `${m} ${u}` : "no url"
    }
    default:
      return ""
  }
}

// ------------------------------------------------------------
// Serialize builder tree → API payload (flattened shape)
// ------------------------------------------------------------

interface ApiStep {
  step_type: string
  step_config: Record<string, unknown>
  branches?: { yes?: ApiStep[]; no?: ApiStep[] }
}

export function toApiSteps(steps: BuilderStep[]): ApiStep[] {
  return steps.map((s) => ({
    step_type: s.step_type,
    step_config: s.step_config,
    branches: s.branches
      ? { yes: toApiSteps(s.branches.yes), no: toApiSteps(s.branches.no) }
      : undefined,
  }))
}

/**
 * Convert server-returned step tree (from loadStepsTree) into the
 * builder-local shape with client ids.
 */
export interface ServerStepNode {
  id: string
  step_type: string
  step_config: Record<string, unknown>
  branches: { yes: ServerStepNode[]; no: ServerStepNode[] }
}

export function fromServerSteps(nodes: ServerStepNode[]): BuilderStep[] {
  return nodes.map((n) => ({
    cid: cid(),
    step_type: n.step_type as AutomationStepType,
    step_config: n.step_config ?? {},
    branches:
      n.step_type === "condition"
        ? {
            yes: fromServerSteps(n.branches?.yes ?? []),
            no: fromServerSteps(n.branches?.no ?? []),
          }
        : undefined,
  }))
}
