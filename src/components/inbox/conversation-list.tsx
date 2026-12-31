"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { PhotoOrInitials, nameInitials } from "@/components/ui/photo-or-initials";
import {
  CONVERSATION_SELECT,
  matchesContactFilters,
  normalizeConversations,
} from "@/lib/inbox/conversations";
import { useAuth } from "@/hooks/use-auth";
import { useWhatsAppNumbers, numberName } from "@/hooks/use-whatsapp-numbers";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationStatus, Tag, Contact } from "@/types";
import { Search, ChevronDown, X, ListFilter, UserPlus } from "lucide-react";
import { format, isToday, isYesterday } from "date-fns";
import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  WhatsAppIcon,
  MessengerIcon,
  InstagramIcon,
} from "@/components/icons/social-icons";

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  /** `unreadComplete`: the batch contains every unread chat in the account. */
  onConversationsLoaded: (
    conversations: Conversation[],
    opts?: { unreadComplete?: boolean },
  ) => void;
  resyncToken?: number;
}

export type PlatformFilter = "all" | "whatsapp" | "facebook" | "instagram";
type InboxFilter = ConversationStatus | "all" | "unread";
type TabFilter = "all" | "unread" | "mine";

const AVATAR_COLORS = [
  "bg-[#0e3b33] text-[#2dd4bf]", // PN: Dark teal
  "bg-[#451a03] text-[#f59e0b]", // KT: Dark amber
  "bg-[#172554] text-[#60a5fa]", // RS: Dark blue
  "bg-[#4c0519] text-[#fb7185]", // MI: Dark rose
  "bg-[#1e293b] text-[#94a3b8]", // VG: Dark slate
  "bg-[#3b0764] text-[#c084fc]", // Dark purple
  "bg-[#14532d] text-[#4ade80]", // Dark emerald
];

function getAvatarColor(name: string) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash += name.charCodeAt(i);
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

const FAST_INITIAL_BATCH = 60;
const UNREAD_BATCH = 100;
const PAGE_BATCH_SIZE = 60;
const SOCIAL_SYNC_COOLDOWN_MS = 3 * 60 * 1000;
let cachedUserId: string | null = null;
let cachedConversations: Conversation[] = [];
const STORAGE_PREFIX = "wacrm:inbox:top-convs-v1:";

/**
 * Forget the cached list. Needed after chats are deleted: the inbox keeps
 * cached rows that a reload doesn't return, so they would linger as ghosts.
 */
export function clearInboxCache() {
  cachedConversations = [];
  cachedUserId = null;
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith(STORAGE_PREFIX))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    // Storage unavailable — nothing cached there.
  }
}
let lastSocialSyncAt = 0;

function formatWhatsAppTime(dateStr?: string) {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  const now = new Date();
  const diffMinutes = Math.floor((now.getTime() - date.getTime()) / (1000 * 60));
  if (diffMinutes < 1) return "Just now";
  if (diffMinutes < 60) return `${diffMinutes}m`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24 && isToday(date)) return `${diffHours}h`;
  if (isYesterday(date)) return "Yesterday";
  return format(date, "dd/MM/yy");
}

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  resyncToken = 0,
}: ConversationListProps) {
  const t = useTranslations("Inbox.conversationList");
  const { user } = useAuth();
  const router = useRouter();

  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: t("filterAll"), value: "all" },
    { label: t("filterUnread"), value: "unread" },
    { label: t("filterOpen"), value: "open" },
    { label: t("filterPending"), value: "pending" },
    { label: t("filterClosed"), value: "closed" },
  ], [t]);

  const [search, setSearch] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(80);
  const [hasMoreRemote, setHasMoreRemote] = useState(true);
  const [loadingMoreRemote, setLoadingMoreRemote] = useState(false);
  const [searchingRemote, setSearchingRemote] = useState(false);
  const nextOffsetRef = useRef<number>(FAST_INITIAL_BATCH);
  const [initialLoading, setInitialLoading] = useState(
    () => conversations.length === 0 && cachedConversations.length === 0
  );
  const [tabFilter, setTabFilter] = useState<TabFilter>("all");
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>("all");
  // Which WhatsApp number's chats to show (migration 057). Only offered
  // when the account has more than one number.
  const [numberFilter, setNumberFilter] = useState<string>("all");
  const { numbers: waNumbers, isMulti: multiNumber, byId: numberById } = useWhatsAppNumbers();
  // A removed number (or single-number account) shows everything.
  const activeNumberFilter =
    multiNumber && waNumbers.some((n) => n.id === numberFilter) ? numberFilter : "all";

  // Contact-based filters
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);

  // Dynamic unread counters per social platform
  const platformCounts = useMemo(() => {
    let all = 0;
    let whatsapp = 0;
    let facebook = 0;
    let instagram = 0;

    for (const c of conversations) {
      const unread = Number(c.unread_count) || 0;
      if (unread > 0) {
        all += unread;
        const ch = c.channel || "whatsapp";
        if (ch === "facebook") facebook += unread;
        else if (ch === "instagram") instagram += unread;
        else whatsapp += unread;
      }
    }
    return { all, whatsapp, facebook, instagram };
  }, [conversations]);

  // Derived counts for tabs
  const totalUnread = useMemo(() => {
    return conversations.filter((c) => (Number(c.unread_count) || 0) > 0).length;
  }, [conversations]);

  const userId = user?.id;
  const mineCount = useMemo(() => {
    if (!userId) return 0;
    return conversations.filter((c) => c.assigned_agent_id === userId).length;
  }, [conversations, userId]);

  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  // Keep in-memory cache synced with latest conversations state
  useEffect(() => {
    if (conversations.length > 0 && userId) {
      cachedUserId = userId;
      cachedConversations = conversations;

      // Keep the saved snapshot current too: it is what a page refresh
      // paints first, so chats read since the last fetch must not be in it
      // as unread.
      const timer = window.setTimeout(() => {
        try {
          const top = [...conversations]
            .sort((a, b) => (b.last_message_at ?? "").localeCompare(a.last_message_at ?? ""))
            .slice(0, 80);
          localStorage.setItem(`${STORAGE_PREFIX}${userId}`, JSON.stringify(top));
        } catch {
          // Ignore storage quota errors
        }
      }, 300);
      return () => window.clearTimeout(timer);
    }
  }, [conversations, userId]);

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;

    const currentUserKey = userId || "default";
    const storageKey = `${STORAGE_PREFIX}${currentUserKey}`;

    // 0. Instant 0ms hydration from memory cache or localStorage snapshot
    if (userId && cachedUserId === userId && cachedConversations.length > 0) {
      onConversationsLoadedRef.current(cachedConversations);
      setInitialLoading(false);
    } else {
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as Conversation[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            onConversationsLoadedRef.current(parsed);
            setInitialLoading(false);
          }
        }
      } catch {
        // Ignore storage read errors
      }
    }

    (async () => {
      try {
        // 1. Fast Initial Load: top 60 recent chats + all unread chats + recent FB/IG chats in parallel.
        //    Does NOT bulk-download thousands of old broadcast conversations on mount.
        //    Chats with no message yet (last_message_at NULL) sort LAST: Postgres
        //    puts NULLs first in a DESC sort, so hundreds of empty chats used to
        //    fill the first page and push recent WhatsApp chats out of it —
        //    leaving the separately-loaded Instagram/Facebook chats on top.
        const [firstRes, unreadRes, socialRes] = await Promise.all([
          supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .order("id", { ascending: false })
            .range(0, FAST_INITIAL_BATCH - 1),
          supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .gt("unread_count", 0)
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .limit(UNREAD_BATCH),
          supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .in("channel", ["facebook", "instagram"])
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .limit(60),
        ]);

        if (cancelled) return;
        if (firstRes.error) throw firstRes.error;

        const firstBatch = normalizeConversations(
          (firstRes.data ?? []) as Parameters<typeof normalizeConversations>[0]
        );
        const unreadBatch = normalizeConversations(
          (unreadRes.data ?? []) as Parameters<typeof normalizeConversations>[0]
        );
        const socialBatch = normalizeConversations(
          (socialRes.data ?? []) as Parameters<typeof normalizeConversations>[0]
        );

        const seenIds = new Set(firstBatch.map((c) => c.id));
        const mergedInitial = [...firstBatch];
        for (const extra of [...unreadBatch, ...socialBatch]) {
          if (!seenIds.has(extra.id)) {
            seenIds.add(extra.id);
            mergedInitial.push(extra);
          }
        }

        nextOffsetRef.current = firstBatch.length;
        setHasMoreRemote(firstBatch.length >= FAST_INITIAL_BATCH);

        onConversationsLoadedRef.current(mergedInitial, {
          unreadComplete: !unreadRes.error && unreadBatch.length < UNREAD_BATCH,
        });
        setInitialLoading(false);

        // Throttled live Graph API sync for Facebook Messenger & Instagram DMs (max once per 3 min)
        if (Date.now() - lastSocialSyncAt > SOCIAL_SYNC_COOLDOWN_MS) {
          lastSocialSyncAt = Date.now();
          void fetch("/api/meta/social/sync", { method: "POST" })
            .then((r) => (r.ok ? r.json() : null))
            .then(async (syncJson) => {
              if (cancelled || !syncJson) return;
              if (syncJson.syncedThreads > 0 || syncJson.syncedMessages > 0) {
                const { data: freshSocial } = await supabase
                  .from("conversations")
                  .select(CONVERSATION_SELECT)
                  .in("channel", ["facebook", "instagram"])
                  .order("last_message_at", { ascending: false, nullsFirst: false })
                  .limit(60);
                if (!cancelled && freshSocial) {
                  const normalizedFresh = normalizeConversations(
                    freshSocial as Parameters<typeof normalizeConversations>[0]
                  );
                  onConversationsLoadedRef.current(normalizedFresh);
                }
              }
            })
            .catch(() => {});
        }
      } catch (error: unknown) {
        if (cancelled) return;
        setInitialLoading(false);
        const errObj = error as { message?: string; details?: string; hint?: string; code?: string };
        console.error("Failed to fetch conversations:", {
          message: errObj?.message,
          details: errObj?.details,
          hint: errObj?.hint,
          code: errObj?.code,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [resyncToken, userId]);

  // On-demand pagination: load next 60 older conversations when scrolling near bottom
  const loadMoreConversations = useCallback(async () => {
    if (loadingMoreRemote || !hasMoreRemote) return;
    setLoadingMoreRemote(true);
    try {
      const supabase = createClient();
      const from = nextOffsetRef.current;
      const to = from + PAGE_BATCH_SIZE - 1;
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .order("id", { ascending: false })
        .range(from, to);

      if (error || !data) return;
      const normalized = normalizeConversations(
        data as Parameters<typeof normalizeConversations>[0]
      );
      nextOffsetRef.current = from + normalized.length;
      if (normalized.length < PAGE_BATCH_SIZE) {
        setHasMoreRemote(false);
      }
      if (normalized.length > 0) {
        onConversationsLoadedRef.current(normalized);
        setVisibleLimit((prev) => prev + normalized.length);
      }
    } finally {
      setLoadingMoreRemote(false);
    }
  }, [loadingMoreRemote, hasMoreRemote]);

  // Instant debounced server-side search across ALL contacts & conversations
  useEffect(() => {
    const q = search.trim();
    if (q.length < 2) {
      setSearchingRemote(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setSearchingRemote(true);
      try {
        const supabase = createClient();
        const escaped = q.replace(/[%_]/g, "\\$&");
        const pattern = `%${escaped}%`;

        // Find matching contacts by name or phone + conversations by last_message_text in parallel
        const [contactsRes, textConvsRes] = await Promise.all([
          supabase
            .from("contacts")
            .select("id")
            .or(`name.ilike.${pattern},phone.ilike.${pattern}`)
            .limit(40),
          supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .ilike("last_message_text", pattern)
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .limit(40),
        ]);

        if (cancelled) return;

        const merged: Conversation[] = [];
        const seen = new Set<string>();

        if (textConvsRes.data) {
          for (const c of normalizeConversations(
            textConvsRes.data as Parameters<typeof normalizeConversations>[0]
          )) {
            if (!seen.has(c.id)) {
              seen.add(c.id);
              merged.push(c);
            }
          }
        }

        const contactIds = (contactsRes.data ?? []).map((c: { id: string }) => c.id);
        if (contactIds.length > 0) {
          const { data: contactConvs } = await supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .in("contact_id", contactIds)
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .limit(50);

          if (!cancelled && contactConvs) {
            for (const c of normalizeConversations(
              contactConvs as Parameters<typeof normalizeConversations>[0]
            )) {
              if (!seen.has(c.id)) {
                seen.add(c.id);
                merged.push(c);
              }
            }
          }
        }

        if (!cancelled && merged.length > 0) {
          onConversationsLoadedRef.current(merged);
        }
      } catch {
        // Ignore search errors; local filter still shows loaded results
      } finally {
        if (!cancelled) setSearchingRemote(false);
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [search]);

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from("tags").select("*").order("name");
      if (!cancelled && data) setTags(data as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const tg of tags) m.set(tg.id, tg);
    return m;
  }, [tags]);

  const filtered = useMemo(() => {
    let result = conversations;

    // Platform
    if (platformFilter !== "all") {
      result = result.filter((c) => (c.channel || "whatsapp") === platformFilter);
    }

    // WhatsApp number
    if (activeNumberFilter !== "all") {
      result = result.filter(
        (c) => (c.channel || "whatsapp") === "whatsapp" && c.whatsapp_config_id === activeNumberFilter
      );
    }

    // Tab Filter
    if (tabFilter === "unread") {
      result = result.filter((c) => (Number(c.unread_count) || 0) > 0);
    } else if (tabFilter === "mine" && userId) {
      result = result.filter((c) => c.assigned_agent_id === userId);
    }

    // Status filter
    if (filter === "unread") {
      result = result.filter((c) => (Number(c.unread_count) || 0) > 0);
    } else if (filter !== "all") {
      result = result.filter((c) => c.status === filter);
    }

    // Contact tags & company
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? "";
        const phone = c.contact?.phone?.toLowerCase() ?? "";
        const lastMsg = c.last_message_text?.toLowerCase() ?? "";
        return name.includes(q) || phone.includes(q) || lastMsg.includes(q);
      });
    }

    return [...result].sort((a, b) => {
      const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
      const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
      return tb - ta;
    });
  }, [conversations, platformFilter, activeNumberFilter, tabFilter, filter, userId, selectedTagIds, selectedCompany, search]);

  // Trigger a live Graph API sync when user switches to Facebook or Instagram filter
  useEffect(() => {
    if (platformFilter !== "facebook" && platformFilter !== "instagram") return;
    let cancelled = false;
    const supabase = createClient();
    void fetch("/api/meta/social/sync", { method: "POST" })
      .then((r) => (r.ok ? r.json() : null))
      .then(async (syncJson) => {
        if (cancelled || !syncJson) return;
        if (syncJson.syncedThreads > 0 || syncJson.syncedMessages > 0) {
          const { data: freshSocial } = await supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .in("channel", ["facebook", "instagram"])
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .limit(200);
          if (!cancelled && freshSocial) {
            const normalizedFresh = normalizeConversations(
              freshSocial as Parameters<typeof normalizeConversations>[0]
            );
            onConversationsLoadedRef.current(normalizedFresh);
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [platformFilter]);

  const numberCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of conversations) {
      if ((c.channel || "whatsapp") !== "whatsapp" || !c.whatsapp_config_id) continue;
      m.set(c.whatsapp_config_id, (m.get(c.whatsapp_config_id) ?? 0) + 1);
    }
    return m;
  }, [conversations]);


  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  }, []);

  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  return (
    <div className="relative flex h-full w-full max-w-full min-w-0 flex-col bg-[#111b21] text-[#e9edef] lg:bg-card lg:text-foreground lg:w-80 lg:border-r lg:border-border overflow-hidden">
      {/* Top Header - Sticky */}
      <div className="sticky top-0 z-10 bg-[#111b21] flex items-center justify-between px-4 pt-3 pb-2 shrink-0 border-b border-[#222d34]/60 lg:border-border/30 w-full max-w-full">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          <h1 className="text-2xl font-bold tracking-tight text-[#e9edef] lg:text-foreground">Inbox</h1>
          {/* Subtle live realtime connection indicator */}
          <span className="flex h-2 w-2 relative ml-0.5 shrink-0" title="Live sync">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#00a884] opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-[#00a884]" />
          </span>
        </div>
        {/* Right side actions: Search & Filter right in front of Inbox (matching PC view) */}
        <div className="flex items-center gap-2 shrink-0">
          {/* Search Button */}
          <button
            type="button"
            onClick={() => {
              const el = document.getElementById("inbox-search-input");
              if (el) {
                el.focus();
                el.scrollIntoView({ behavior: "smooth", block: "center" });
              }
            }}
            aria-label="Search"
            title="Search"
            className="flex h-10 w-10 items-center justify-center rounded-full bg-[#202c33] hover:bg-[#2a3942] text-[#aebac1] transition-all active:scale-95 border border-white/[0.04] lg:border-border/40 lg:bg-muted/60 lg:hover:bg-muted lg:text-foreground shadow-xs"
          >
            <Search className="h-5 w-5" />
          </button>

          {/* Filter Button with Dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                "relative flex h-10 w-10 items-center justify-center rounded-full bg-[#202c33] hover:bg-[#2a3942] text-[#aebac1] transition-all active:scale-95 border border-white/[0.04] lg:border-border/40 lg:bg-muted/60 lg:hover:bg-muted lg:text-foreground shadow-xs",
                hasContactFilters || filter !== "all"
                  ? "bg-[#00a884]/20 text-[#00a884] border-[#00a884]/40"
                  : ""
              )}
              aria-label="Filter"
              title="Filter"
            >
              <ListFilter className="h-5 w-5" />
              {(hasContactFilters || filter !== "all") && (
                <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-[#00a884] ring-2 ring-[#111b21] lg:ring-card" />
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56 border-border bg-popover shadow-lg">
              <div className="px-2 py-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Status Filter
              </div>
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm flex items-center justify-between",
                    filter === opt.value ? "text-primary font-medium" : "text-popover-foreground"
                  )}
                >
                  <span>{opt.label}</span>
                  {filter === opt.value && <span className="text-xs">✓</span>}
                </DropdownMenuItem>
              ))}

              {tags.length > 0 && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <div className="px-2 py-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    {t("tags")}
                  </div>
                  {tags.slice(0, 8).map((tg) => (
                    <DropdownMenuCheckboxItem
                      key={tg.id}
                      checked={selectedTagIds.includes(tg.id)}
                      onCheckedChange={() => toggleTag(tg.id)}
                      className="text-sm text-popover-foreground"
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className="h-2 w-2 rounded-full shrink-0"
                          style={{ backgroundColor: tg.color }}
                        />
                        <span className="truncate">{tg.name}</span>
                      </span>
                    </DropdownMenuCheckboxItem>
                  ))}
                </>
              )}

              {companies.length > 0 && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <div className="px-2 py-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    {t("company")}
                  </div>
                  <DropdownMenuItem
                    onClick={() => setSelectedCompany(null)}
                    className={cn("text-sm", selectedCompany === null && "text-primary font-medium")}
                  >
                    {t("allCompanies")}
                  </DropdownMenuItem>
                  {companies.slice(0, 5).map((co) => (
                    <DropdownMenuItem
                      key={co}
                      onClick={() => setSelectedCompany(co)}
                      className={cn("text-sm", selectedCompany === co && "text-primary font-medium")}
                    >
                      <span className="truncate">{co}</span>
                    </DropdownMenuItem>
                  ))}
                </>
              )}

              {hasContactFilters && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <DropdownMenuItem
                    onClick={clearContactFilters}
                    className="text-xs text-rose-500 font-medium justify-center"
                  >
                    {t("clearAll")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Modern Search Bar */}
      <div className="px-4 py-2 shrink-0 bg-[#111b21] w-full max-w-full">
        <div className="relative flex items-center w-full max-w-full">
          <Search className="absolute left-3.5 h-4 w-4 text-[#8696a0] pointer-events-none" />
          <Input
            id="inbox-search-input"
            value={search}
            onChange={handleSearchChange}
            placeholder={t("searchPlaceholder") || "Search conversations..."}
            className="h-10 border-0 bg-[#202c33] pl-10 pr-9 text-sm text-[#d1d7db] placeholder:text-[#8696a0] rounded-xl focus-visible:ring-1 focus-visible:ring-[#00a884] transition-all lg:bg-muted/80 lg:border lg:border-border lg:text-foreground"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-3 p-1 rounded-full text-[#8696a0] hover:text-[#d1d7db] transition-colors"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Filter Pills Row */}
      <div className="flex items-center gap-2 overflow-x-auto overflow-y-hidden px-4 py-1.5 no-scrollbar shrink-0 bg-[#111b21] w-full max-w-full">
        {/* All */}
        <button
          type="button"
          onClick={() => {
            setTabFilter("all");
            setFilter("all");
          }}
          className={cn(
            "inline-flex items-center shrink-0 rounded-full px-4 py-1.5 text-xs font-semibold transition-all active:scale-95",
            tabFilter === "all" && filter === "all"
              ? "bg-[#00a884] text-[#111b21] font-bold shadow-none"
              : "bg-[#202c33] text-[#8696a0] hover:bg-[#2a3942] hover:text-[#d1d7db] lg:border-border/40 lg:bg-muted/70 lg:text-muted-foreground"
          )}
        >
          <span>All</span>
        </button>

        {/* Multi-Channel Dots Dropdown: 🟢🔴🔵 ▾ */}
        <DropdownMenu>
          <DropdownMenuTrigger
            className={cn(
              "inline-flex items-center gap-1.5 shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium transition-all active:scale-95",
              platformFilter !== "all"
                ? "bg-[#00a884]/20 text-[#00a884] font-bold border border-[#00a884]/40"
                : "bg-[#202c33] text-[#aebac1] hover:bg-[#2a3942] lg:border-border/40 lg:bg-muted/70 lg:text-muted-foreground"
            )}
            aria-label="Filter by channel"
            title="Filter by channel"
          >
            {platformFilter === "all" ? (
              <span className="flex items-center gap-1">
                <span className="h-2.5 w-2.5 rounded-full bg-[#25D366] shadow-xs" />
                <span className="h-2.5 w-2.5 rounded-full bg-gradient-to-tr from-[#f09433] via-[#dc2743] to-[#bc1888] shadow-xs" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#0084FF] shadow-xs" />
              </span>
            ) : platformFilter === "whatsapp" ? (
              <span className="flex items-center gap-1.5 text-[#25D366] font-bold">
                <WhatsAppIcon className="h-3 w-3 fill-current" />
                <span>WhatsApp</span>
              </span>
            ) : platformFilter === "facebook" ? (
              <span className="flex items-center gap-1.5 text-[#0084FF] font-bold">
                <MessengerIcon className="h-3 w-3 fill-current" />
                <span>Facebook</span>
              </span>
            ) : (
              <span className="flex items-center gap-1.5 text-pink-400 font-bold">
                <InstagramIcon className="h-3 w-3 fill-current" />
                <span>Instagram</span>
              </span>
            )}
            <ChevronDown className="h-3 w-3 opacity-70 ml-0.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="border-border bg-popover shadow-md">
            <DropdownMenuItem
              onClick={() => setPlatformFilter("all")}
              className={cn(
                "text-sm flex items-center justify-between gap-3",
                platformFilter === "all" && "text-primary font-bold"
              )}
            >
              <span>All Channels</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setPlatformFilter("whatsapp")}
              className={cn(
                "text-sm flex items-center justify-between gap-3",
                platformFilter === "whatsapp" && "text-emerald-500 font-bold"
              )}
            >
              <span className="flex items-center gap-2">
                <WhatsAppIcon className="h-3.5 w-3.5 fill-current text-emerald-500" /> WhatsApp
              </span>
              {platformCounts.whatsapp > 0 && (
                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.2 text-[10px] font-bold text-emerald-500">
                  {platformCounts.whatsapp}
                </span>
              )}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setPlatformFilter("facebook")}
              className={cn(
                "text-sm flex items-center justify-between gap-3",
                platformFilter === "facebook" && "text-blue-500 font-bold"
              )}
            >
              <span className="flex items-center gap-2">
                <MessengerIcon className="h-3.5 w-3.5 fill-current text-blue-500" /> Facebook
              </span>
              {platformCounts.facebook > 0 && (
                <span className="rounded-full bg-blue-500/15 px-1.5 py-0.2 text-[10px] font-bold text-blue-500">
                  {platformCounts.facebook}
                </span>
              )}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setPlatformFilter("instagram")}
              className={cn(
                "text-sm flex items-center justify-between gap-3",
                platformFilter === "instagram" && "text-pink-500 font-bold"
              )}
            >
              <span className="flex items-center gap-2">
                <InstagramIcon className="h-3.5 w-3.5 fill-current text-pink-500" /> Instagram
              </span>
              {platformCounts.instagram > 0 && (
                <span className="rounded-full bg-pink-500/15 px-1.5 py-0.2 text-[10px] font-bold text-pink-500">
                  {platformCounts.instagram}
                </span>
              )}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {/* WhatsApp number filter — only with several numbers (057) */}
        {multiNumber && (
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                "inline-flex items-center gap-1.5 shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium transition-all active:scale-95 max-w-[11rem]",
                activeNumberFilter !== "all"
                  ? "bg-[#00a884]/20 text-[#00a884] font-bold border border-[#00a884]/40"
                  : "bg-[#202c33] text-[#aebac1] hover:bg-[#2a3942] lg:border-border/40 lg:bg-muted/70 lg:text-muted-foreground"
              )}
            >
              <span className="truncate">
                {activeNumberFilter === "all"
                  ? t("allNumbers")
                  : numberName(numberById(activeNumberFilter) ?? { label: null, display_phone_number: null, phone_number_id: "" })}
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="border-border bg-popover shadow-md min-w-52">
              <DropdownMenuItem
                onClick={() => setNumberFilter("all")}
                className={cn(
                  "text-sm flex items-center justify-between gap-3",
                  activeNumberFilter === "all" && "text-primary font-bold"
                )}
              >
                <span>{t("allNumbers")}</span>
              </DropdownMenuItem>
              {waNumbers.map((n) => (
                <DropdownMenuItem
                  key={n.id}
                  onClick={() => setNumberFilter(n.id)}
                  className={cn(
                    "text-sm flex items-center justify-between gap-3",
                    activeNumberFilter === n.id && "text-primary font-bold"
                  )}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{numberName(n)}</span>
                    {n.label && n.display_phone_number && (
                      <span className="truncate text-[11px] font-normal text-muted-foreground">
                        {n.display_phone_number}
                      </span>
                    )}
                  </span>
                  {(numberCounts.get(n.id) ?? 0) > 0 && (
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.2 text-[10px] font-bold text-muted-foreground">
                      {numberCounts.get(n.id)}
                    </span>
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {/* Unread · 3 */}
        <button
          type="button"
          onClick={() => {
            setTabFilter(tabFilter === "unread" ? "all" : "unread");
          }}
          className={cn(
            "inline-flex items-center shrink-0 rounded-full px-4 py-1.5 text-xs font-semibold transition-all active:scale-95",
            tabFilter === "unread"
              ? "bg-[#00a884] text-[#111b21] font-bold shadow-none"
              : "bg-[#202c33] text-[#8696a0] hover:bg-[#2a3942] hover:text-[#d1d7db] lg:border-border/40 lg:bg-muted/70 lg:text-muted-foreground"
          )}
        >
          <span>Unread</span>
          <span className="mx-1 opacity-70">·</span>
          <span>{totalUnread}</span>
        </button>

        {/* Mine · 9 */}
        <button
          type="button"
          onClick={() => {
            setTabFilter(tabFilter === "mine" ? "all" : "mine");
          }}
          className={cn(
            "inline-flex items-center shrink-0 rounded-full px-4 py-1.5 text-xs font-semibold transition-all active:scale-95",
            tabFilter === "mine"
              ? "bg-[#00a884] text-[#111b21] font-bold shadow-none"
              : "bg-[#202c33] text-[#8696a0] hover:bg-[#2a3942] hover:text-[#d1d7db] lg:border-border/40 lg:bg-muted/70 lg:text-muted-foreground"
          )}
        >
          <span>Mine</span>
          <span className="mx-1 opacity-70">·</span>
          <span>{mineCount}</span>
        </button>
      </div>

      {hasContactFilters && (
        <div className="flex flex-wrap items-center gap-1.5 px-4 pb-2">
          {selectedTagIds.map((id) => {
            const tag = tagsById.get(id);
            return (
              <button
                key={id}
                onClick={() => toggleTag(id)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                />
                <span className="max-w-24 truncate">{tag?.name ?? t("tags")}</span>
                <X className="h-3 w-3" />
              </button>
            );
          })}
          {selectedCompany && (
            <button
              onClick={() => setSelectedCompany(null)}
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
            >
              <span className="max-w-24 truncate">{selectedCompany}</span>
              <X className="h-3 w-3" />
            </button>
          )}
          <button
            onClick={clearContactFilters}
            className="px-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            {t("clearAll")}
          </button>
        </div>
      )}

      {/* Conversation Items List with native touch scrolling */}
      <div
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 400) {
            if (visibleLimit < filtered.length) {
              setVisibleLimit((prev) => Math.min(prev + 100, filtered.length));
            } else if (hasMoreRemote && !loadingMoreRemote && !search.trim()) {
              void loadMoreConversations();
            }
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden w-full max-w-full [-webkit-overflow-scrolling:touch] overscroll-y-contain [touch-action:pan-y] pb-24"
      >
        {initialLoading && conversations.length === 0 ? (
          <div className="divide-y divide-[#222d34]/40 lg:divide-border/30">
            {Array.from({ length: 8 }).map((_, idx) => (
              <div
                key={idx}
                className="flex items-center gap-3.5 px-4 py-3 animate-pulse"
              >
                <div className="h-12 w-12 shrink-0 rounded-full bg-[#202c33] lg:bg-muted" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="h-3.5 w-32 rounded bg-[#202c33] lg:bg-muted" />
                    <div className="h-2.5 w-10 rounded bg-[#202c33] lg:bg-muted" />
                  </div>
                  <div className="h-3 w-48 rounded bg-[#202c33]/80 lg:bg-muted/70" />
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-center px-6">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-white/[0.05] border border-white/10 mb-3">
              <Search className="h-6 w-6 text-neutral-500" />
            </div>
            <p className="text-sm font-semibold text-neutral-300">
              {t("noConversations")}
            </p>
            <p className="mt-1 text-xs text-neutral-500 max-w-xs">
              {search
                ? "Try searching with a different name or phone number."
                : "New customer chats and broadcast messages will appear here."}
            </p>
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="mt-3 text-xs font-semibold text-[#00a884] hover:underline"
              >
                Clear search
              </button>
            )}
          </div>
        ) : (
          <>
            {filtered.slice(0, visibleLimit).map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                contact={conv.contact}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                t={t}
                numberLabel={
                  multiNumber && (conv.channel || "whatsapp") === "whatsapp"
                    ? (() => {
                        const n = numberById(conv.whatsapp_config_id);
                        return n ? numberName(n) : t("removedNumber");
                      })()
                    : null
                }
              />
            ))}
            {searchingRemote && (
              <div className="py-3 text-center text-xs text-muted-foreground">
                Searching all contacts…
              </div>
            )}
            {!search.trim() && hasMoreRemote && (
              <div className="px-4 py-3 text-center">
                <button
                  type="button"
                  disabled={loadingMoreRemote}
                  onClick={() => void loadMoreConversations()}
                  className="w-full rounded-lg border border-border/60 bg-muted/40 py-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 transition-colors"
                >
                  {loadingMoreRemote ? "Loading older chats…" : "Load older chats"}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Floating Action Button (FAB) - Compact Add Subscriber Button */}
      <button
        type="button"
        onClick={() => router.push("/contacts")}
        className="fixed bottom-20 right-4 z-30 flex h-12 w-12 items-center justify-center rounded-full bg-[#00a884] text-white shadow-[0_4px_18px_rgba(0,168,132,0.45)] hover:bg-[#02906f] active:scale-90 transition-all lg:hidden"
        aria-label="Add Subscriber"
        title="Add Subscriber"
      >
        <UserPlus className="h-5.5 w-5.5" />
      </button>
    </div>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  contact?: Contact | null;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  t: (key: string, values?: Record<string, string | number>) => string;
  /** Which WhatsApp number this chat is on — set only for multi-number
   *  accounts (migration 057). */
  numberLabel?: string | null;
}

function ConversationItem({
  conversation,
  contact,
  isActive,
  onSelect,
  t,
  numberLabel,
}: ConversationItemProps) {
  const displayName =
    contact?.name ||
    contact?.phone ||
    (conversation as unknown as { contact_phone?: string; phone_number?: string }).contact_phone ||
    (conversation as unknown as { contact_phone?: string; phone_number?: string }).phone_number ||
    t("unknownContact");
  const initials = nameInitials(displayName, "WA");
  const channel = conversation.channel || "whatsapp";

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const timeDisplay = formatWhatsAppTime(conversation.last_message_at);
  const avatarBg = getAvatarColor(displayName);
  const previewText = conversation.last_message_text || t("noMessagesYet");
  const unreadCount = Number(conversation.unread_count) || 0;

  return (
    <div className="relative group w-full max-w-full min-w-0 overflow-hidden">
      <button
        type="button"
        onClick={handleClick}
        className={cn(
          "flex w-full max-w-full min-w-0 items-center gap-3.5 px-4 py-3 text-left transition-all relative select-none overflow-hidden",
          isActive
            ? "bg-[#2a3942] lg:border-l-2 lg:border-[#00a884]"
            : "hover:bg-[#202c33] active:bg-[#2a3942]"
        )}
      >
        {/* Avatar with Channel Badge */}
        <div className="relative shrink-0">
          <div
            className={cn(
              "flex h-12 w-12 items-center justify-center overflow-hidden rounded-full font-bold text-sm tracking-wide shadow-xs select-none",
              avatarBg
            )}
          >
            <PhotoOrInitials
              src={contact?.avatar_url}
              alt={displayName}
              className="h-12 w-12 rounded-full object-cover"
              fallback={<span>{initials}</span>}
            />
          </div>
          {/* Overlapping channel badge at bottom right of avatar */}
          <span
            className={cn(
              "absolute -bottom-0.5 -right-0.5 flex h-4.5 w-4.5 items-center justify-center rounded-full ring-2 ring-[#111b21] lg:ring-card shadow-xs text-white",
              channel === "facebook"
                ? "bg-[#0084FF]"
                : channel === "instagram"
                ? "bg-gradient-to-tr from-[#f09433] via-[#dc2743] to-[#bc1888]"
                : "bg-[#25D366]"
            )}
          >
            {channel === "facebook" ? (
              <MessengerIcon className="h-2.5 w-2.5 fill-current" />
            ) : channel === "instagram" ? (
              <InstagramIcon className="h-2.5 w-2.5 fill-current" />
            ) : (
              <WhatsAppIcon className="h-2.5 w-2.5 fill-current" />
            )}
          </span>
        </div>

        {/* Center text content: Name and Preview */}
        <div className="min-w-0 flex-1 overflow-hidden">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="truncate font-bold text-[15px] text-[#e9edef] lg:text-foreground tracking-tight">
              {displayName}
            </span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center rounded px-1.5 py-0.2 text-[9px] font-extrabold uppercase tracking-wider",
                channel === "facebook"
                  ? "bg-blue-500/15 text-[#0084FF] border border-blue-500/30"
                  : channel === "instagram"
                  ? "bg-pink-500/15 text-pink-400 border border-pink-500/30"
                  : "bg-emerald-500/15 text-[#25D366] border border-emerald-500/30"
              )}
            >
              {channel === "facebook" ? "FB" : channel === "instagram" ? "IG" : "WA"}
            </span>
            {numberLabel && (
              <span
                className="inline-flex min-w-0 max-w-[7.5rem] shrink items-center rounded px-1.5 py-0.2 text-[10px] font-semibold border border-[#222d34] text-[#8696a0] lg:border-border/60 lg:text-muted-foreground"
                title={t("onNumber", { name: numberLabel })}
              >
                <span className="truncate">{numberLabel}</span>
              </span>
            )}
          </div>
          <p className="truncate text-[13px] text-[#8696a0] font-normal leading-relaxed mt-0.5">
            {previewText}
          </p>
        </div>

        {/* Far Right Column: Time on top, Unread Badge on bottom */}
        <div className="flex flex-col items-end justify-between shrink-0 self-stretch py-0.5 ml-2">
          <span className={cn(
            "text-[11px] whitespace-nowrap font-medium transition-colors",
            unreadCount > 0 ? "text-[#00a884] font-bold" : "text-[#8696a0]"
          )}>
            {timeDisplay}
          </span>
          {unreadCount > 0 ? (
            <span
              className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-[#00a884] px-1.5 text-[11px] font-bold text-[#111b21] shadow-none"
              title={`${unreadCount} unread messages`}
            >
              {unreadCount}
            </span>
          ) : null}
        </div>
      </button>

      {/* Inset Divider starting after avatar — quintessential WhatsApp look */}
      <div className="ml-[72px] border-b border-[#222d34] lg:border-border/30" />
    </div>
  );
}
