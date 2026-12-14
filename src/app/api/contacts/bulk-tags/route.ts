import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { fetchAllRows, IN_CHUNK } from '@/lib/supabase/fetch-all';

type BulkAction = 'replace' | 'add' | 'remove';
type BulkScope = 'all' | 'selected' | 'filtered_tags' | 'all_with_tag';

const UPSERT_CHUNK = 500;
const TAG_COLORS = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#ec4899',
  '#06b6d4',
  '#f97316',
];

function uniqueStrings(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()))];
}

/**
 * GET /api/contacts/bulk-tags
 * Returns all tags in the account along with exact contact counts per tag.
 */
export async function GET() {
  try {
    const ctx = await requireRole('agent');
    const admin = supabaseAdmin();

    const { data: tags, error: tagErr } = await admin
      .from('tags')
      .select('id, name, color')
      .eq('account_id', ctx.accountId)
      .order('name', { ascending: true });

    if (tagErr) {
      return NextResponse.json({ error: tagErr.message }, { status: 500 });
    }

    const tagList = tags ?? [];
    const tagIds = tagList.map((t) => t.id);
    const counts: Record<string, number> = {};
    for (const id of tagIds) counts[id] = 0;

    if (tagIds.length > 0) {
      // Count via per-tag head count in parallel (fast & index-backed, no 1000-row cap)
      await Promise.all(
        tagIds.map(async (tagId) => {
          const { count } = await admin
            .from('contact_tags')
            .select('contact_id', { count: 'exact', head: true })
            .eq('tag_id', tagId);
          counts[tagId] = count ?? 0;
        }),
      );
    }

    const { count: totalContacts } = await admin
      .from('contacts')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', ctx.accountId);

    return NextResponse.json({
      tags: tagList.map((t) => ({ ...t, contact_count: counts[t.id] ?? 0 })),
      totalContacts: totalContacts ?? 0,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/contacts/bulk-tags
 * Bulk replace (move from Tag A -> Tag B), bulk add, or bulk remove tags
 * across selected contacts, filtered-tag contacts, or all contacts in the account.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const admin = supabaseAdmin();
    const body = (await request.json().catch(() => null)) as {
      action?: BulkAction;
      scope?: BulkScope;
      fromTagId?: string;
      toTagId?: string;
      tagIds?: string[];
      newTagName?: string;
      newTagColor?: string;
      contactIds?: string[];
      filterTagIds?: string[];
    } | null;

    const action = body?.action;
    if (action !== 'replace' && action !== 'add' && action !== 'remove') {
      return NextResponse.json({ error: 'Invalid action. Expected replace, add, or remove.' }, { status: 400 });
    }

    const scope: BulkScope = body?.scope || (action === 'replace' ? 'all_with_tag' : 'selected');

    // Load all valid tags for this account so we can verify ownership strictly
    const { data: accountTags, error: tagsErr } = await admin
      .from('tags')
      .select('id, name, color')
      .eq('account_id', ctx.accountId);

    if (tagsErr) {
      return NextResponse.json({ error: tagsErr.message }, { status: 500 });
    }
    const validTagIds = new Set((accountTags ?? []).map((t) => t.id));

    // Optionally create a new tag on the fly (for replace -> new tag, or add -> new tag)
    let createdTag: { id: string; name: string; color: string } | null = null;
    const rawNewName = typeof body?.newTagName === 'string' ? body.newTagName.trim() : '';
    if (rawNewName && (action === 'replace' || action === 'add')) {
      const existingByName = (accountTags ?? []).find(
        (t) => t.name.toLowerCase() === rawNewName.toLowerCase(),
      );
      if (existingByName) {
        createdTag = existingByName;
      } else {
        const chosenColor =
          typeof body?.newTagColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.newTagColor)
            ? body.newTagColor
            : TAG_COLORS[Math.floor(Math.random() * TAG_COLORS.length)];
        const { data: insertedTag, error: createErr } = await admin
          .from('tags')
          .insert({
            account_id: ctx.accountId,
            user_id: ctx.userId,
            name: rawNewName,
            color: chosenColor,
          })
          .select('id, name, color')
          .single();
        if (createErr || !insertedTag) {
          return NextResponse.json(
            { error: createErr?.message || 'Failed to create new tag' },
            { status: 500 },
          );
        }
        createdTag = insertedTag;
        validTagIds.add(insertedTag.id);
      }
    }

    // Helper: resolve verified contact IDs belonging to ctx.accountId
    const resolveSelectedContactIds = async (rawIds: string[]): Promise<string[]> => {
      if (rawIds.length === 0) return [];
      const verified: string[] = [];
      for (let i = 0; i < rawIds.length; i += IN_CHUNK) {
        const chunk = rawIds.slice(i, i + IN_CHUNK);
        const { data } = await admin
          .from('contacts')
          .select('id')
          .eq('account_id', ctx.accountId)
          .in('id', chunk);
        for (const r of data ?? []) verified.push(r.id);
      }
      return verified;
    };

    const resolveContactsWithAnyTag = async (tagIds: string[]): Promise<string[]> => {
      const safeTagIds = tagIds.filter((id) => validTagIds.has(id));
      if (safeTagIds.length === 0) return [];
      const rows = await fetchAllRows<{ contact_id: string }>((from, to) =>
        admin
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', safeTagIds)
          .order('contact_id', { ascending: true })
          .range(from, to),
      );
      return [...new Set(rows.map((r) => r.contact_id))];
    };

    const resolveAllAccountContactIds = async (): Promise<string[]> => {
      const rows = await fetchAllRows<{ id: string }>((from, to) =>
        admin
          .from('contacts')
          .select('id')
          .eq('account_id', ctx.accountId)
          .order('id', { ascending: true })
          .range(from, to),
      );
      return rows.map((r) => r.id);
    };

    // =========================================================================
    // ACTION 1: REPLACE / MOVE TAG (From Tag A -> To Tag B)
    // =========================================================================
    if (action === 'replace') {
      const fromTagId = typeof body?.fromTagId === 'string' ? body.fromTagId.trim() : '';
      const toTagId = createdTag?.id || (typeof body?.toTagId === 'string' ? body.toTagId.trim() : '');

      if (!fromTagId || !validTagIds.has(fromTagId)) {
        return NextResponse.json({ error: 'Please select a valid source tag to replace.' }, { status: 400 });
      }
      if (!toTagId || !validTagIds.has(toTagId)) {
        return NextResponse.json({ error: 'Please select or create a valid target tag.' }, { status: 400 });
      }
      if (fromTagId === toTagId) {
        return NextResponse.json({ error: 'Source tag and target tag cannot be the same.' }, { status: 400 });
      }

      let targetContactIds: string[];
      if (scope === 'selected') {
        const selectedIds = await resolveSelectedContactIds(uniqueStrings(body?.contactIds));
        if (selectedIds.length === 0) {
          return NextResponse.json({ ok: true, action, affectedContacts: 0, createdTag });
        }
        // Only contacts among selected that actually have fromTagId
        const matching: string[] = [];
        for (let i = 0; i < selectedIds.length; i += IN_CHUNK) {
          const chunk = selectedIds.slice(i, i + IN_CHUNK);
          const { data } = await admin
            .from('contact_tags')
            .select('contact_id')
            .eq('tag_id', fromTagId)
            .in('contact_id', chunk);
          for (const r of data ?? []) matching.push(r.contact_id);
        }
        targetContactIds = [...new Set(matching)];
      } else {
        targetContactIds = await resolveContactsWithAnyTag([fromTagId]);
      }

      if (targetContactIds.length === 0) {
        return NextResponse.json({ ok: true, action, affectedContacts: 0, createdTag });
      }

      // 1. Add target tag (deduplicated via unique constraint)
      for (let i = 0; i < targetContactIds.length; i += UPSERT_CHUNK) {
        const chunk = targetContactIds.slice(i, i + UPSERT_CHUNK);
        const { error: upErr } = await admin
          .from('contact_tags')
          .upsert(
            chunk.map((contact_id) => ({ contact_id, tag_id: toTagId })),
            { onConflict: 'contact_id,tag_id', ignoreDuplicates: true },
          );
        if (upErr) {
          return NextResponse.json({ error: `Failed to assign target tag: ${upErr.message}` }, { status: 500 });
        }
      }

      // 2. Remove source tag
      for (let i = 0; i < targetContactIds.length; i += IN_CHUNK) {
        const chunk = targetContactIds.slice(i, i + IN_CHUNK);
        const { error: delErr } = await admin
          .from('contact_tags')
          .delete()
          .eq('tag_id', fromTagId)
          .in('contact_id', chunk);
        if (delErr) {
          return NextResponse.json({ error: `Failed to remove source tag: ${delErr.message}` }, { status: 500 });
        }
      }

      return NextResponse.json({
        ok: true,
        action,
        affectedContacts: targetContactIds.length,
        createdTag,
      });
    }

    // =========================================================================
    // ACTION 2: BULK ADD TAGS
    // =========================================================================
    if (action === 'add') {
      const tagIds = uniqueStrings(body?.tagIds).filter((id) => validTagIds.has(id));
      if (createdTag && !tagIds.includes(createdTag.id)) {
        tagIds.push(createdTag.id);
      }
      if (tagIds.length === 0) {
        return NextResponse.json({ error: 'Select or create at least one tag to add.' }, { status: 400 });
      }

      let targetContactIds: string[] = [];
      if (scope === 'selected') {
        targetContactIds = await resolveSelectedContactIds(uniqueStrings(body?.contactIds));
      } else if (scope === 'filtered_tags') {
        targetContactIds = await resolveContactsWithAnyTag(uniqueStrings(body?.filterTagIds));
      } else {
        targetContactIds = await resolveAllAccountContactIds();
      }

      if (targetContactIds.length === 0) {
        return NextResponse.json({ ok: true, action, affectedContacts: 0, createdTag });
      }

      for (const tagId of tagIds) {
        for (let i = 0; i < targetContactIds.length; i += UPSERT_CHUNK) {
          const chunk = targetContactIds.slice(i, i + UPSERT_CHUNK);
          const { error: upErr } = await admin
            .from('contact_tags')
            .upsert(
              chunk.map((contact_id) => ({ contact_id, tag_id: tagId })),
              { onConflict: 'contact_id,tag_id', ignoreDuplicates: true },
            );
          if (upErr) {
            return NextResponse.json({ error: `Failed to add tags: ${upErr.message}` }, { status: 500 });
          }
        }
      }

      return NextResponse.json({
        ok: true,
        action,
        affectedContacts: targetContactIds.length,
        tagCount: tagIds.length,
        createdTag,
      });
    }

    // =========================================================================
    // ACTION 3: BULK REMOVE TAGS
    // =========================================================================
    const removeTagIds = uniqueStrings(body?.tagIds).filter((id) => validTagIds.has(id));
    if (removeTagIds.length === 0) {
      return NextResponse.json({ error: 'Select at least one tag to remove.' }, { status: 400 });
    }

    if (scope === 'all') {
      // Because tag_id is already verified to belong to ctx.accountId, deleting
      // all contact_tags rows for removeTagIds is both instant and multi-tenant safe.
      const affectedContactIds = await resolveContactsWithAnyTag(removeTagIds);
      if (affectedContactIds.length === 0) {
        return NextResponse.json({ ok: true, action, affectedContacts: 0 });
      }

      const { error: delErr } = await admin
        .from('contact_tags')
        .delete()
        .in('tag_id', removeTagIds);

      if (delErr) {
        return NextResponse.json({ error: `Failed to remove tags: ${delErr.message}` }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        action,
        affectedContacts: affectedContactIds.length,
        tagCount: removeTagIds.length,
      });
    }

    const targetContactIds =
      scope === 'filtered_tags'
        ? await resolveContactsWithAnyTag(uniqueStrings(body?.filterTagIds))
        : await resolveSelectedContactIds(uniqueStrings(body?.contactIds));

    if (targetContactIds.length === 0) {
      return NextResponse.json({ ok: true, action, affectedContacts: 0 });
    }

    for (let i = 0; i < targetContactIds.length; i += IN_CHUNK) {
      const chunk = targetContactIds.slice(i, i + IN_CHUNK);
      const { error: delErr } = await admin
        .from('contact_tags')
        .delete()
        .in('tag_id', removeTagIds)
        .in('contact_id', chunk);
      if (delErr) {
        return NextResponse.json({ error: `Failed to remove tags: ${delErr.message}` }, { status: 500 });
      }
    }

    return NextResponse.json({
      ok: true,
      action,
      affectedContacts: targetContactIds.length,
      tagCount: removeTagIds.length,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
