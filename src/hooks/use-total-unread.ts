"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import type { Conversation } from "@/types";

const CONVERSATION_READ_EVENT = "aibotflow:conversation-read";

/**
 * Notify all mounted unread-count listeners immediately when the user
 * opens/reads a conversation, so app logo / sidebar / dock badges drop
 * in 0ms without waiting for the Supabase Realtime round-trip.
 */
export function dispatchConversationRead(conversationId: string): void {
  if (typeof window === "undefined" || !conversationId) return;
  try {
    window.dispatchEvent(
      new CustomEvent(CONVERSATION_READ_EVENT, {
        detail: { conversationId },
      }),
    );
  } catch {
    // ignore
  }
}

export interface UnreadCounts {
  /** Sum of unread_count across all conversations (like official WhatsApp). */
  unreadMessages: number;
  /** Number of distinct conversations with unread_count > 0. */
  unreadChats: number;
}

/**
 * Live unread inbox summary for the signed-in user.
 * - Queries only `unread_count > 0` so it stays fast and never misses rows
 *   even when an account has thousands of broadcast conversations.
 * - Subscribes to Realtime changes on `conversations`.
 * - Listens to instant client-side read events (`dispatchConversationRead`).
 * - Re-syncs automatically when the app/tab regains visibility or network.
 * - Returns 0 whenever the user is signed out.
 */
export function useUnreadCounts(): UnreadCounts {
  const { user } = useAuth();
  const [counts, setCounts] = useState<UnreadCounts>({
    unreadMessages: 0,
    unreadChats: 0,
  });

  // Live local mirror of {conversationId: unread_count} for O(1) incremental updates.
  const countsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!user) {
      countsRef.current = new Map();
      setCounts({ unreadMessages: 0, unreadChats: 0 });
      return;
    }

    const supabase = createClient();
    let cancelled = false;
    // When each chat was last seen as read here, so a fetch that started
    // before that can't put its count back.
    const readAt = new Map<string, number>();

    const recompute = () => {
      let unreadMessages = 0;
      let unreadChats = 0;
      for (const n of countsRef.current.values()) {
        if (n > 0) {
          unreadMessages += n;
          unreadChats += 1;
        }
      }
      setCounts((prev) =>
        prev.unreadMessages === unreadMessages && prev.unreadChats === unreadChats
          ? prev
          : { unreadMessages, unreadChats },
      );
    };

    const fetchUnread = async () => {
      const startedAt = Date.now();
      // Only fetch conversations with unread_count > 0 so accounts with
      // thousands of read/broadcast chats never hit PostgREST's 1000-row cap.
      const { data, error } = await supabase
        .from("conversations")
        .select("id, unread_count")
        .gt("unread_count", 0);
      if (cancelled || error || !data) return;

      const map = new Map<string, number>();
      for (const row of data as { id: string; unread_count: number | null }[]) {
        const n = Number(row.unread_count) || 0;
        if (n > 0 && (readAt.get(row.id) ?? 0) < startedAt) map.set(row.id, n);
      }
      countsRef.current = map;
      recompute();
    };

    void fetchUnread();

    const channel = supabase
      .channel(`total-unread-realtime-${user.id.slice(0, 8)}-${Math.random().toString(36).slice(2, 7)}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "conversations" },
        (payload) => {
          const map = countsRef.current;
          if (payload.eventType === "DELETE") {
            const oldRow = payload.old as Partial<Conversation>;
            if (oldRow.id) map.delete(oldRow.id);
          } else {
            const row = payload.new as Conversation;
            const n = Number(row.unread_count) || 0;
            if (n > 0) {
              map.set(row.id, n);
              readAt.delete(row.id);
            } else {
              readAt.set(row.id, Date.now());
              map.delete(row.id);
            }
          }
          recompute();
        },
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          void fetchUnread();
        }
      });

    const handleReadEvent = (evt: Event) => {
      const convId = (evt as CustomEvent<{ conversationId?: string }>).detail
        ?.conversationId;
      if (!convId) return;
      readAt.set(convId, Date.now());
      if (countsRef.current.delete(convId)) {
        recompute();
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        void fetchUnread();
      }
    };

    window.addEventListener(CONVERSATION_READ_EVENT, handleReadEvent);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);
    window.addEventListener("online", handleVisibilityOrFocus);

    // Safety-net resync every 60s in case a mobile WebView socket slept
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchUnread();
      }
    }, 60_000);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener(CONVERSATION_READ_EVENT, handleReadEvent);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      window.removeEventListener("online", handleVisibilityOrFocus);
      supabase.removeChannel(channel);
    };
  }, [user]);

  return counts;
}

/**
 * Total unread inbound messages across all conversations for the signed-in user.
 */
export function useTotalUnread(): number {
  return useUnreadCounts().unreadMessages;
}
