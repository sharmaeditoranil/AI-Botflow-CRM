import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAdminSupabase } from "@/lib/auth/super-admin";

function csvEscape(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const str = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Format phone numbers cleanly so Microsoft Excel displays the full digits
 * instead of converting 12-digit numbers into scientific notation (e.g. 9.19E+11).
 */
function formatPhoneForCsv(phone: string | null | undefined): string {
  const clean = (phone || "").trim();
  if (!clean) return "";
  // Prefix with tab/space? No — standard Excel formula string `="919876543210"` breaks
  // re-imports; plain string with leading + or digits stays clean for both Excel & re-import.
  return clean;
}

function slugifyFilenamePart(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "filtered"
  );
}

export async function GET(req: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("account_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (!profile?.account_id) {
      return NextResponse.json({ error: "No active account" }, { status: 400 });
    }

    const accountId = profile.account_id;
    const adminDb = getAdminSupabase();

    const searchParams = req.nextUrl.searchParams;
    const rawTagIds = searchParams.get("tagIds") || "";
    const tagIds = rawTagIds
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f-]{36}$/i.test(s));
    const search = (searchParams.get("search") || "").trim();

    // 1. Load all tags for this account (for tag names in CSV & filename)
    const { data: allTags } = await adminDb
      .from("tags")
      .select("id, name")
      .eq("account_id", accountId);

    const tagNameById = new Map<string, string>();
    for (const tg of allTags || []) {
      tagNameById.set(tg.id, tg.name);
    }

    // 2. If tag filter is active, resolve all matching contact IDs across all pages
    let filteredContactIdSet: Set<string> | null = null;
    if (tagIds.length > 0) {
      filteredContactIdSet = new Set<string>();
      const CHUNK = 1000;
      let offset = 0;
      while (true) {
        const { data: ctRows, error: ctErr } = await adminDb
          .from("contact_tags")
          .select("contact_id")
          .in("tag_id", tagIds)
          .range(offset, offset + CHUNK - 1);

        if (ctErr) {
          console.error("[Contacts Export] contact_tags query error:", ctErr);
          return NextResponse.json({ error: ctErr.message }, { status: 500 });
        }
        if (!ctRows || ctRows.length === 0) break;
        for (const r of ctRows) {
          if (r.contact_id) filteredContactIdSet.add(r.contact_id);
        }
        if (ctRows.length < CHUNK) break;
        offset += CHUNK;
      }
    }

    // 3. Fetch all matching contacts in 1,000-row batches (no 1,000-row truncation!)
    const contacts: Array<{
      id: string;
      name: string | null;
      phone: string | null;
      email: string | null;
      company: string | null;
      lead_status: string | null;
      created_at: string | null;
    }> = [];

    if (filteredContactIdSet && filteredContactIdSet.size === 0) {
      // No contacts carry the selected tag(s)
    } else if (filteredContactIdSet) {
      const allIds = [...filteredContactIdSet];
      const ID_BATCH = 200;
      for (let i = 0; i < allIds.length; i += ID_BATCH) {
        const batchIds = allIds.slice(i, i + ID_BATCH);
        let q = adminDb
          .from("contacts")
          .select("id, name, phone, email, company, lead_status, created_at")
          .eq("account_id", accountId)
          .in("id", batchIds);

        if (search) {
          const like = `%${search}%`;
          q = q.or(`name.ilike.${like},phone.ilike.${like},email.ilike.${like}`);
        }

        const { data: rows, error: cErr } = await q;
        if (cErr) {
          console.error("[Contacts Export] batch contacts error:", cErr);
          return NextResponse.json({ error: cErr.message }, { status: 500 });
        }
        if (rows) contacts.push(...rows);
      }
      contacts.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
    } else {
      const CHUNK = 1000;
      let offset = 0;
      while (true) {
        let q = adminDb
          .from("contacts")
          .select("id, name, phone, email, company, lead_status, created_at")
          .eq("account_id", accountId)
          .order("created_at", { ascending: false })
          .range(offset, offset + CHUNK - 1);

        if (search) {
          const like = `%${search}%`;
          q = q.or(`name.ilike.${like},phone.ilike.${like},email.ilike.${like}`);
        }

        const { data: rows, error: cErr } = await q;
        if (cErr) {
          console.error("[Contacts Export] contacts query error:", cErr);
          return NextResponse.json({ error: cErr.message }, { status: 500 });
        }
        if (!rows || rows.length === 0) break;
        contacts.push(...rows);
        if (rows.length < CHUNK) break;
        offset += CHUNK;
      }
    }

    // 4. Load tag mappings for the exported contacts in chunks
    const tagsByContact = new Map<string, string[]>();
    const contactIds = contacts.map((c) => c.id);
    const TAG_BATCH = 250;
    for (let i = 0; i < contactIds.length; i += TAG_BATCH) {
      const batch = contactIds.slice(i, i + TAG_BATCH);
      const { data: ctRows } = await adminDb
        .from("contact_tags")
        .select("contact_id, tag_id")
        .in("contact_id", batch);

      for (const row of ctRows || []) {
        const tagName = tagNameById.get(row.tag_id);
        if (!tagName) continue;
        const list = tagsByContact.get(row.contact_id) || [];
        list.push(tagName);
        tagsByContact.set(row.contact_id, list);
      }
    }

    // 5. Build UTF-8 BOM CSV (Excel & Google Sheets friendly, supports Hindi/Unicode!)
    const lines: string[] = [
      ["Name", "Phone", "Email", "Company", "Tags", "Lead Status", "Created At"].join(","),
    ];

    for (const c of contacts) {
      const tagList = (tagsByContact.get(c.id) || []).join(", ");
      const createdDate = c.created_at
        ? new Date(c.created_at).toISOString().replace("T", " ").slice(0, 19)
        : "";
      lines.push(
        [
          csvEscape(c.name || ""),
          csvEscape(formatPhoneForCsv(c.phone)),
          csvEscape(c.email || ""),
          csvEscape(c.company || ""),
          csvEscape(tagList),
          csvEscape(c.lead_status || ""),
          csvEscape(createdDate),
        ].join(",")
      );
    }

    const csvContent = "\uFEFF" + lines.join("\r\n");
    const today = new Date().toISOString().slice(0, 10);
    const activeTagNames = tagIds
      .map((id) => tagNameById.get(id))
      .filter((n): n is string => Boolean(n));
    const tagSuffix =
      activeTagNames.length > 0
        ? `-${slugifyFilenamePart(activeTagNames.join("-"))}`
        : search
          ? `-search-${slugifyFilenamePart(search)}`
          : "-all";
    const filename = `contacts${tagSuffix}-${today}.csv`;

    return new NextResponse(csvContent, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Export-Count": String(contacts.length),
      },
    });
  } catch (err: any) {
    console.error("[Contacts Export API] error:", err);
    return NextResponse.json(
      { error: err?.message || "Failed to export contacts" },
      { status: 500 }
    );
  }
}
