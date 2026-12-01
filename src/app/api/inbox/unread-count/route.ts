import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/**
 * Returns the authenticated user's total unread inbox message count and
 * unread conversation count. Used by the Android background worker,
 * Electron desktop shell, and web/PWA badge sync.
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { loggedIn: false, unreadMessages: 0, unreadChats: 0 },
        {
          status: 200,
          headers: { "Cache-Control": "no-store, max-age=0" },
        },
      );
    }

    const { data, error } = await supabase
      .from("conversations")
      .select("unread_count")
      .gt("unread_count", 0);

    if (error || !data) {
      return NextResponse.json(
        { loggedIn: true, unreadMessages: 0, unreadChats: 0 },
        {
          status: 200,
          headers: { "Cache-Control": "no-store, max-age=0" },
        },
      );
    }

    let unreadMessages = 0;
    let unreadChats = 0;
    for (const row of data as { unread_count: number | null }[]) {
      const n = Number(row.unread_count) || 0;
      if (n > 0) {
        unreadMessages += n;
        unreadChats += 1;
      }
    }

    return NextResponse.json(
      { loggedIn: true, unreadMessages, unreadChats },
      {
        status: 200,
        headers: { "Cache-Control": "no-store, max-age=0" },
      },
    );
  } catch {
    return NextResponse.json(
      { loggedIn: false, unreadMessages: 0, unreadChats: 0 },
      {
        status: 200,
        headers: { "Cache-Control": "no-store, max-age=0" },
      },
    );
  }
}
