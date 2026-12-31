import { createClient } from "@/lib/supabase/client";
import type { Conversation } from "@/types";

const RETRY_DELAYS_MS = [1_000, 4_000];

const unreadOf = (c: Conversation) => Number(c.unread_count) || 0;
const timeOf = (iso?: string | null) => (iso ? new Date(iso).getTime() : 0);

/**
 * Persist "this chat has been read" so every other device sees it too.
 *
 * Deliberately does not look at the unread count this device holds: that
 * copy can already say 0 (cleared optimistically, or loaded from the local
 * snapshot) while the database still has unread messages, which is how a
 * chat used to come back as unread after a refresh. The `gt` filter makes
 * the call free when there is nothing to clear — no row changes, so no
 * realtime event and no update loop.
 *
 * Skipped while the tab is hidden: a chat left open on an unattended
 * computer must not swallow new messages for the user's other devices.
 * The inbox calls this again when the tab becomes visible.
 */
export async function markConversationRead(conversationId: string): Promise<void> {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  for (let attempt = 0; ; attempt++) {
    const { error } = await createClient()
      .from("conversations")
      .update({ unread_count: 0 })
      .eq("id", conversationId)
      .gt("unread_count", 0);
    if (!error) return;
    if (attempt >= RETRY_DELAYS_MS.length) {
      console.error("Failed to mark conversation as read:", error.message);
      return;
    }
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
  }
}

/**
 * A list row's unread badge, honouring chats already read on this device:
 * a stale snapshot can't re-show unread for a conversation with no newer
 * message than the one that was latest when it was last open.
 *
 * `readUpTo` holds that message's `last_message_at`, not the device clock,
 * so a phone whose clock runs ahead can't hide genuinely new messages.
 */
export function withReadState(
  conv: Conversation,
  readUpTo: Map<string, number>,
): Conversation {
  if (unreadOf(conv) === 0) return conv;
  const upTo = readUpTo.get(conv.id);
  if (!upTo) return conv;
  return timeOf(conv.last_message_at) <= upTo ? { ...conv, unread_count: 0 } : conv;
}

/**
 * Merge freshly loaded rows into the list already on screen.
 *
 * `unreadComplete` means `loaded` contains every unread chat in the
 * account. A row we still show as unread that isn't in it was therefore
 * read somewhere else, so its badge is cleared. Without this, unread chats
 * older than the first page kept the badge from the local snapshot.
 */
export function mergeLoadedConversations(
  prev: Conversation[],
  loaded: Conversation[],
  opts: { activeId?: string | null; unreadComplete?: boolean } = {},
): Conversation[] {
  const { activeId, unreadComplete = false } = opts;
  const asActive = (c: Conversation) =>
    c.id === activeId && unreadOf(c) > 0 ? { ...c, unread_count: 0 } : c;

  if (prev.length === 0) return loaded.map(asActive);

  const prevMap = new Map(prev.map((c) => [c.id, c]));
  const loadedIds = new Set(loaded.map((c) => c.id));
  const seen = new Set<string>();
  const merged: Conversation[] = [];

  // Brand-new realtime conversations that arrived since the fetch started.
  const topLoadedTime = timeOf(loaded[0]?.last_message_at);
  for (const p of prev) {
    if (loadedIds.has(p.id)) continue;
    if (!topLoadedTime || (p.last_message_at && timeOf(p.last_message_at) >= topLoadedTime)) {
      seen.add(p.id);
      merged.push(p);
    }
  }

  for (const item of loaded) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const existing = prevMap.get(item.id);
    const existingIsFresher =
      existing?.last_message_at &&
      item.last_message_at &&
      timeOf(existing.last_message_at) > timeOf(item.last_message_at);
    merged.push(
      asActive(
        existing && existingIsFresher
          ? { ...item, ...existing, contact: existing.contact ?? item.contact }
          : item,
      ),
    );
  }

  // Older conversations a quick resync didn't cover.
  for (const p of prev) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    merged.push(unreadComplete && unreadOf(p) > 0 ? { ...p, unread_count: 0 } : p);
  }

  return merged;
}
