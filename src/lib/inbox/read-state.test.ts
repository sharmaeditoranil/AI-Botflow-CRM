import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "@/types";

const h = vi.hoisted(() => ({
  results: [] as { error: { message: string } | null }[],
  calls: [] as unknown[][],
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      update: (v: unknown) => ({
        eq: (_c: string, id: string) => ({
          gt: async (col: string, n: number) => {
            h.calls.push([v, id, col, n]);
            return h.results.shift() ?? { error: null };
          },
        }),
      }),
    }),
  }),
}));

import { markConversationRead, mergeLoadedConversations, withReadState } from "./read-state";

const conv = (id: string, minute: number, unread = 0) =>
  ({
    id,
    unread_count: unread,
    last_message_at: new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString(),
  }) as Conversation;
const unread = (list: Conversation[]) =>
  Object.fromEntries(list.map((c) => [c.id, c.unread_count]));

describe("mergeLoadedConversations", () => {
  it("clears a stale badge on an old chat when the load has every unread chat", () => {
    const prev = [conv("new", 30), conv("old", 1, 3)];
    const out = mergeLoadedConversations(prev, [conv("new", 30)], { unreadComplete: true });
    expect(unread(out)).toEqual({ new: 0, old: 0 });
  });

  it("keeps the badge when the load is only a partial batch", () => {
    const out = mergeLoadedConversations([conv("old", 1, 3)], [conv("new", 30)]);
    expect(unread(out)).toEqual({ new: 0, old: 3 });
  });

  it("keeps a message that arrived while the load was in flight", () => {
    const prev = [conv("a", 40, 1), conv("b", 41, 2)];
    const out = mergeLoadedConversations(prev, [conv("a", 30), conv("c", 29)], {
      unreadComplete: true,
    });
    expect(unread(out)).toEqual({ a: 1, b: 2, c: 0 });
  });

  it("takes a read made on another device", () => {
    const out = mergeLoadedConversations([conv("a", 30, 2)], [conv("a", 30, 0)]);
    expect(unread(out)).toEqual({ a: 0 });
  });

  it("never shows a badge on the open chat", () => {
    expect(unread(mergeLoadedConversations([], [conv("a", 1, 2)], { activeId: "a" }))).toEqual({ a: 0 });
    expect(
      unread(mergeLoadedConversations([conv("a", 1)], [conv("a", 2, 2)], { activeId: "a" })),
    ).toEqual({ a: 0 });
  });
});

describe("withReadState", () => {
  const upTo = new Map([["a", new Date(conv("a", 10).last_message_at!).getTime()]]);
  it("hides unread up to the message that was read, not newer ones", () => {
    expect(withReadState(conv("a", 10, 2), upTo).unread_count).toBe(0);
    expect(withReadState(conv("a", 11, 1), upTo).unread_count).toBe(1);
    expect(withReadState(conv("b", 1, 1), upTo).unread_count).toBe(1);
  });
});

describe("markConversationRead", () => {
  beforeEach(() => {
    h.results = [];
    h.calls = [];
    vi.useFakeTimers();
    vi.stubGlobal("document", { visibilityState: "visible" });
  });

  it("only touches rows that are still unread", async () => {
    await markConversationRead("a");
    expect(h.calls).toEqual([[{ unread_count: 0 }, "a", "unread_count", 0]]);
  });

  it("retries after a failed request", async () => {
    h.results = [{ error: { message: "offline" } }];
    const p = markConversationRead("a");
    await vi.runAllTimersAsync();
    await p;
    expect(h.calls).toHaveLength(2);
  });

  it("does nothing while the tab is hidden", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    await markConversationRead("a");
    expect(h.calls).toHaveLength(0);
  });
});
