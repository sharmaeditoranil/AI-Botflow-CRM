// ============================================================
// /api/account/members
//
// GET  — Lists every member of the caller's account. Any member can call.
// POST — Creates an invite link for an email address and emails it.
//        The person joins only by accepting it. Admin+, plan seat limit.
// ============================================================

import { NextResponse } from "next/server";
import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";
import { canManageMembers, isAccountRole } from "@/lib/auth/roles";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  clampExpiryDays,
  generateInviteToken,
  inviteExpiresAt,
  inviteUrl,
} from "@/lib/auth/invitations";
import { getSeatStatus, seatLimitMessage } from "@/lib/billing/seats";
import { sendBrevoTeamInviteEmail } from "@/lib/email/brevo";
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from "@/lib/rate-limit";
import { getBaseUrl } from "@/app/api/account/invitations/route";
import type { AccountMember } from "@/types";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ProfileRow {
  user_id: string;
  full_name: string | null;
  email: string | null;
  avatar_url: string | null;
  account_role: string;
  created_at: string;
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const { data, error } = await ctx.supabase
      .from("profiles")
      .select("user_id, full_name, email, avatar_url, account_role, created_at")
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: true });

    if (error) {
      console.error("[GET /api/account/members] fetch error:", error);
      return NextResponse.json(
        { error: "Failed to load members" },
        { status: 500 },
      );
    }

    const canSeeEmails = canManageMembers(ctx.role);

    const members: AccountMember[] = (data as ProfileRow[]).flatMap((row) => {
      if (!isAccountRole(row.account_role)) return [];
      return [
        {
          user_id: row.user_id,
          full_name: row.full_name ?? "",
          email: canSeeEmails ? row.email : null,
          avatar_url: row.avatar_url,
          role: row.account_role,
          joined_at: row.created_at,
        },
      ];
    });

    // Seat usage for the roster header (admins only; it drives the
    // invite button). A failure here must not break the member list.
    let seats: { used: number; max: number; unlimited: boolean; full: boolean } | null = null;
    if (canSeeEmails) {
      seats = await getSeatStatus(createAdminClient(), ctx.accountId).catch(() => null);
    }

    return NextResponse.json({ members, seats });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const admin = createAdminClient();

    const limit = checkRateLimit(
      `admin:inviteCreate:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      email?: unknown;
      role?: unknown;
      expiresInDays?: unknown;
      label?: unknown;
    } | null;

    const email =
      typeof body?.email === "string" ? body.email.trim().toLowerCase() : null;
    const role = body?.role;

    if (!isAccountRole(role) || role === "owner") {
      return NextResponse.json(
        { error: "'role' must be one of admin, agent, viewer" },
        { status: 400 },
      );
    }

    if (!email || !EMAIL_RE.test(email) || email.length > 254) {
      return NextResponse.json(
        { error: "Please enter a valid email address" },
        { status: 400 },
      );
    }

    // Already in this team? (escape LIKE wildcards: "a_b@x.com" must not
    // match "axb@x.com").
    const { data: existing } = await admin
      .from("profiles")
      .select("user_id, account_id")
      .ilike("email", email.replace(/[\\%_]/g, (c) => `\\${c}`))
      .limit(5);
    if ((existing ?? []).some((p) => p.account_id === ctx.accountId)) {
      return NextResponse.json(
        { error: "This person is already a member of your team" },
        { status: 400 },
      );
    }

    const seats = await getSeatStatus(admin, ctx.accountId);
    if (seats.full) {
      return NextResponse.json(
        { error: seatLimitMessage(seats), code: "seat_limit" },
        { status: 403 },
      );
    }

    // Everyone joins through an invite link they accept themselves. An
    // admin used to be able to pull any registered user into their team
    // just by typing that person's email — no consent, and the person's
    // own account (wallet included) was deleted on the spot.
    const expiryDays = clampExpiryDays(
      typeof body?.expiresInDays === "number" ? body.expiresInDays : undefined,
    );
    const { token, hash } = generateInviteToken();
    const { data: inv, error: invErr } = await admin
      .from("account_invitations")
      .insert({
        account_id: ctx.accountId,
        token_hash: hash,
        role,
        created_by_user_id: ctx.userId,
        label: email,
        expires_at: inviteExpiresAt(expiryDays).toISOString(),
      })
      .select("id, role, label, expires_at, created_at")
      .single();

    if (invErr || !inv) {
      console.error("[POST /api/account/members] invite insert error:", invErr);
      return NextResponse.json(
        { error: "Failed to create invitation" },
        { status: 500 },
      );
    }

    const url = inviteUrl(token, getBaseUrl(request));

    // Email the link (best effort — the admin still gets the link to share).
    const { data: inviter } = await admin
      .from("profiles")
      .select("full_name")
      .eq("user_id", ctx.userId)
      .maybeSingle();
    const mail = await sendBrevoTeamInviteEmail({
      toEmail: email,
      inviterName: inviter?.full_name?.trim() || "Your teammate",
      teamName: ctx.account.name || "our team",
      roleLabel: role.charAt(0).toUpperCase() + role.slice(1),
      inviteUrl: url,
      expiresInDays: expiryDays,
    });

    return NextResponse.json(
      {
        ok: true,
        addedDirectly: false,
        invited: true,
        invitation: inv,
        url,
        email,
        emailed: mail.success,
        alreadyRegistered: (existing ?? []).length > 0,
        expiresInDays: expiryDays,
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
