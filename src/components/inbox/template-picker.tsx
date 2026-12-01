"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { MessageTemplate } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import {
  ArrowLeft,
  ChevronRight,
  LayoutTemplate,
  Loader2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { MEDIA_MAX_BYTES_BY_KIND, uploadAccountMedia } from "@/lib/storage/upload-media";
import { extractVariableIndices } from "@/lib/whatsapp/template-validators";
import { useTranslations } from "next-intl";

export interface TemplateSendValues {
  body: string[];
  headerText?: string;
  headerMediaUrl?: string;
  buttonParams?: Record<number, string>;
}

interface TemplatePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (template: MessageTemplate, values: TemplateSendValues) => void;
  wabaId?: string | null;
  numberLabel?: string | null;
}

function renderBodyPreview(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, raw) => {
    const idx = Number(raw) - 1;
    const value = params[idx];
    return value && value.trim().length > 0 ? value : `{{${raw}}}`;
  });
}

interface UrlButtonSlot {
  index: number;
  text: string;
  url: string;
}

/**
 * Templates may need values for: body variables, a text-header
 * variable, and per-URL-button suffixes. Collect them all so the
 * send-message path doesn't 400 on missing parameters.
 */
function collectVariableSlots(template: MessageTemplate): {
  bodyVars: number[];
  headerVarCount: number;
  urlButtonSlots: UrlButtonSlot[];
} {
  const bodyVars = extractVariableIndices(template.body_text);
  const headerVarCount =
    template.header_type === "text" && template.header_content
      ? extractVariableIndices(template.header_content).length
      : 0;
  const urlButtonSlots: UrlButtonSlot[] = [];
  (template.buttons ?? []).forEach((b, i) => {
    if (b.type === "URL" && extractVariableIndices(b.url).length > 0) {
      urlButtonSlots.push({ index: i, text: b.text, url: b.url });
    }
  });
  return { bodyVars, headerVarCount, urlButtonSlots };
}

export function TemplatePicker({
  open,
  onOpenChange,
  onSelect,
  wabaId,
  numberLabel,
}: TemplatePickerProps) {
  const t = useTranslations("Inbox.templatePicker");

  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<MessageTemplate | null>(null);
  const [params, setParams] = useState<string[]>([]);
  const [headerText, setHeaderText] = useState<string>("");
  const [headerMediaUrl, setHeaderMediaUrl] = useState<string>("");
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [uploadedName, setUploadedName] = useState<string>("");
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const [buttonParams, setButtonParams] = useState<Record<number, string>>({});

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    (async () => {
      setLoading(true);
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        if (!cancelled) {
          setTemplates([]);
          setLoading(false);
        }
        return;
      }

      // Scope by RLS (message_templates_select → is_account_member), NOT by
      // user_id. Templates are account-owned.
      let query = supabase
        .from("message_templates")
        .select("*")
        .eq("status", "APPROVED")
        .order("created_at", { ascending: false });

      if (wabaId) {
        query = query.eq("waba_id", wabaId);
      }

      const { data, error } = await query;

      if (cancelled) return;
      if (error) {
        console.error("Failed to fetch templates:", error);
        setTemplates([]);
      } else {
        const rows = (data as MessageTemplate[]) ?? [];
        setTemplates(rows);
      }
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open, wabaId]);

  function resetSelection() {
    setSelected(null);
    setParams([]);
    setHeaderText("");
    setHeaderMediaUrl("");
    setButtonParams({});
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetSelection();
    onOpenChange(next);
  }

  function pickTemplate(template: MessageTemplate) {
    const slots = collectVariableSlots(template);
    const isMedia = ["image", "document", "video"].includes(
      (template.header_type || "").toLowerCase(),
    );
    const isMetaTempUrl = (u?: string | null) =>
      !!u && /(?:scontent\.whatsapp\.net|fbcdn\.net|lookaside\.fbsbx\.com)/i.test(u);

    // Never treat Meta's expiring review CDN handle (`scontent.whatsapp.net` / `fbcdn.net`)
    // as a valid prefilled send-time media URL — Meta rejects expired review handles at send time.
    const defaultMedia =
      template.header_media_url && !isMetaTempUrl(template.header_media_url)
        ? template.header_media_url
        : "";
    setHeaderMediaUrl(defaultMedia);
    setUploadedName("");

    // Always open the configuration/upload dialog for ANY media template (image/video/document)
    // so the user can upload, preview, or verify the attachment before sending.
    const noInputsNeeded =
      !isMedia &&
      slots.bodyVars.length === 0 &&
      slots.headerVarCount === 0 &&
      slots.urlButtonSlots.length === 0;

    if (noInputsNeeded) {
      onSelect(template, { body: [] });
      handleOpenChange(false);
      return;
    }
    setSelected(template);
    setParams(new Array(slots.bodyVars.length).fill(""));
    setHeaderText("");
    setButtonParams({});
  }

  function confirm() {
    if (!selected) return;
    const values: TemplateSendValues = { body: params };
    if (headerText.trim()) values.headerText = headerText.trim();
    if (headerMediaUrl.trim()) values.headerMediaUrl = headerMediaUrl.trim();
    if (Object.keys(buttonParams).length > 0) {
      values.buttonParams = Object.fromEntries(
        Object.entries(buttonParams).map(([k, v]) => [Number(k), v.trim()]),
      );
    }
    onSelect(selected, values);
    handleOpenChange(false);
  }

  const slots = useMemo(
    () => (selected ? collectVariableSlots(selected) : null),
    [selected],
  );
  const selectedHeaderType = (selected?.header_type || "").toLowerCase();
  const isSelectedMedia =
    !!selected && ["image", "document", "video"].includes(selectedHeaderType);
  const canConfirm =
    !!selected &&
    !!slots &&
    slots.bodyVars.every((_, i) => (params[i] ?? "").trim().length > 0) &&
    (slots.headerVarCount === 0 || headerText.trim().length > 0) &&
    (!isSelectedMedia || headerMediaUrl.trim().length > 0) &&
    slots.urlButtonSlots.every(
      (s) => (buttonParams[s.index] ?? "").trim().length > 0,
    );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="border-border bg-popover sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-popover-foreground">
            <LayoutTemplate className="h-4 w-4 text-primary" />
            {selected ? selected.name : t("sendTemplate")}
            {!selected && numberLabel && (
              <Badge variant="outline" className="text-xs font-normal">
                {numberLabel}
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {selected
              ? t("fillPlaceholders")
              : t("pickTemplate")}
          </DialogDescription>
        </DialogHeader>

        {!selected ? (
          <div className="max-h-[60vh] space-y-2 overflow-y-auto">
            {loading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-primary" />
              </div>
            ) : templates.length === 0 ? (
              <div className="rounded-md border border-border bg-background/50 p-6 text-center">
                <p className="text-sm text-popover-foreground">{t("noApprovedTemplates")}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("noApprovedTemplatesHint")}
                </p>
              </div>
            ) : (
              templates.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => pickTemplate(t)}
                  className="w-full rounded-md border border-border bg-background/50 p-3 text-left transition-colors hover:border-primary/40 hover:bg-popover"
                >
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-popover-foreground">
                          {t.name}
                        </p>
                        <Badge className="border border-primary/30 bg-primary/20 text-[10px] text-primary">
                          {t.category}
                        </Badge>
                        {t.header_type && ["image", "video", "document"].includes(t.header_type.toLowerCase()) && (
                          <Badge
                            variant="outline"
                            className="border-amber-500/40 bg-amber-500/10 text-[10px] uppercase text-amber-600 dark:text-amber-300"
                          >
                            {t.header_type}
                          </Badge>
                        )}
                        {t.language && (
                          <span className="text-[10px] uppercase text-muted-foreground">
                            {t.language}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                        {t.body_text}
                      </p>
                    </div>
                    <ChevronRight className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                  </div>
                </button>
              ))
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="rounded-md border border-border bg-background/50 p-3">
              <p className="mb-1 text-xs text-muted-foreground">{t("preview")}</p>
              <p className="whitespace-pre-wrap text-sm text-popover-foreground">
                {renderBodyPreview(selected.body_text, params)}
              </p>
              {selected.footer_text && (
                <p className="mt-2 text-xs italic text-muted-foreground">
                  {selected.footer_text}
                </p>
              )}
            </div>
            {isSelectedMedia && (
              <div className="space-y-1.5">
                <Label className="text-xs text-popover-foreground">
                  {selectedHeaderType === "document"
                    ? "Document Attachment / URL (PDF)"
                    : selectedHeaderType === "image"
                      ? "Image Attachment / URL"
                      : "Video Attachment / URL (MP4)"}
                </Label>
                <div className="flex gap-2">
                  <Input
                    value={headerMediaUrl}
                    onChange={(e) => {
                      setHeaderMediaUrl(e.target.value);
                      setUploadedName("");
                    }}
                    placeholder={
                      selectedHeaderType === "video"
                        ? "https://example.com/video.mp4"
                        : selectedHeaderType === "image"
                          ? "https://example.com/image.jpg"
                          : "https://example.com/file.pdf"
                    }
                    className="min-w-0 flex-1 border-border bg-muted text-foreground placeholder:text-muted-foreground"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-9 shrink-0 gap-1.5"
                    disabled={uploadingMedia}
                    onClick={() => mediaInputRef.current?.click()}
                  >
                    {uploadingMedia ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                    {uploadingMedia
                      ? "Uploading…"
                      : selectedHeaderType === "video"
                        ? "Upload Video"
                        : selectedHeaderType === "image"
                          ? "Upload Image"
                          : "Upload File"}
                  </Button>
                  <input
                    ref={mediaInputRef}
                    type="file"
                    className="hidden"
                    accept={
                      selectedHeaderType === "image"
                        ? "image/jpeg,image/png,.jpg,.jpeg,.png"
                        : selectedHeaderType === "video"
                          ? "video/mp4,video/3gpp,.mp4,.3gp"
                          : "application/pdf,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt"
                    }
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      const kind = selectedHeaderType as "image" | "video" | "document" | undefined;
                      if (!file || !kind) return;
                      const max = MEDIA_MAX_BYTES_BY_KIND[kind];
                      if (file.size > max) {
                        toast.error(
                          `File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Limit is ${Math.round(max / 1024 / 1024)} MB.`,
                        );
                        return;
                      }
                      setUploadingMedia(true);
                      try {
                        const { publicUrl } = await uploadAccountMedia("chat-media", file);
                        setHeaderMediaUrl(publicUrl);
                        setUploadedName(file.name);
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : "Upload failed");
                      } finally {
                        setUploadingMedia(false);
                      }
                    }}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {uploadedName
                    ? `Uploaded: ${uploadedName}`
                    : selectedHeaderType === "image"
                      ? "Upload a JPG/PNG (max 5 MB) or paste a public link."
                      : selectedHeaderType === "video"
                        ? "Upload an MP4 video (max 16 MB) or paste a public video link."
                        : "Upload a PDF/document (max 16 MB) or paste a public link."}
                </p>
                {selectedHeaderType === "image" && /^https?:\/\//.test(headerMediaUrl) && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={headerMediaUrl}
                    alt=""
                    className="mt-1 max-h-28 rounded-md border border-border object-contain"
                  />
                )}
                {selectedHeaderType === "video" && /^https?:\/\//.test(headerMediaUrl) && (
                  <video
                    src={headerMediaUrl}
                    controls
                    playsInline
                    className="mt-1 max-h-36 w-full rounded-md border border-border bg-black"
                  />
                )}
              </div>
            )}
            {slots && slots.headerVarCount > 0 && (
              <div className="space-y-1">
                <Label className="text-xs text-popover-foreground">
                  {`Header {{1}}`}
                </Label>
                <Input
                  value={headerText}
                  onChange={(e) => setHeaderText(e.target.value)}
                  placeholder={t("headerValuePlaceholder")}
                  className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                />
              </div>
            )}
            {slots?.bodyVars.map((v, i) => (
              <div key={v} className="space-y-1">
                <Label className="text-xs text-popover-foreground">{`Body {{${v}}}`}</Label>
                <Input
                  value={params[i] ?? ""}
                  onChange={(e) => {
                    const next = [...params];
                    next[i] = e.target.value;
                    setParams(next);
                  }}
                  placeholder={t("bodyValuePlaceholder", { val: `{{${v}}}` })}
                  className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                />
              </div>
            ))}
            {slots?.urlButtonSlots.map((slot) => (
              <div key={slot.index} className="space-y-1">
                <Label className="text-xs text-popover-foreground">
                  {`URL button "${slot.text}" — value for `}{`{{1}}`}
                </Label>
                <Input
                  value={buttonParams[slot.index] ?? ""}
                  onChange={(e) =>
                    setButtonParams((prev) => ({
                      ...prev,
                      [slot.index]: e.target.value,
                    }))
                  }
                  placeholder={t("urlSuffixValuePlaceholder")}
                  className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                />
                <p className="text-[10px] text-muted-foreground break-all">
                  {t("finalUrl", { url: slot.url.replace(/\{\{1\}\}/g, buttonParams[slot.index] || "{{1}}") })}
                </p>
              </div>
            ))}
          </div>
        )}

        <DialogFooter className="gap-2">
          {selected ? (
            <>
              <Button
                variant="outline"
                onClick={resetSelection}
                className="border-border text-popover-foreground hover:bg-muted"
              >
                <ArrowLeft className="h-4 w-4" />
                {t("back")}
              </Button>
              <Button
                disabled={!canConfirm}
                onClick={confirm}
                className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {t("send")}
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              onClick={() => handleOpenChange(false)}
              className="border-border text-popover-foreground hover:bg-muted"
            >
              {t("cancel")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
