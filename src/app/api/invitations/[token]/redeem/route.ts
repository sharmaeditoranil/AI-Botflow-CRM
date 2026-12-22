// ============================================================
// POST /api/invitations/[token]/redeem
//
// Authenticated. Caller atomically moves from their personal
// account (created at signup) to the inviter's account with the
// invite's role.
//
// Solves the data-guard conflict caused by auto-seeded tags/pipelines
// created during signup (migration 056). Real domain data (contacts,
// conversations, broadcasts, whatsapp_config) is preserved and guarded.
// ============================================================

import { NextResponse } from "next/server";
import { hashInviteToken } from "@/lib/auth/invitations";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getSeatStatus } from "@/lib/billing/seats";

function getClientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  const xri = request.headers.get("x-real-ip");
  if (xri) return xri.trim();
  return "unknown";
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const ip = getClientIp(request);
  const limit = checkRateLimit(`redeem:${ip}`, RATE_LIMITS.invitationRedeem);
  if (!limit.success) return rateLimitResponse(limit);

  const { token } = await params;
  if (!token || typeof token !== "string") {
    return NextResponse.json(
      { error: "Missing invitation token" },
      { status: 400 },
    );
  }

  // Verify caller's authenticated session
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const tokenHash = hashInviteToken(token);
  const admin = createAdminClient();

  // 1. Fetch invitation record
  const { data: inv, error: invErr } = await admin
    .from("account_invitations")
    .select("*")
    .eq("token_hash", tokenHash)
    .maybeSingle();

  if (invErr || !inv) {
    return NextResponse.json(
      { error: "Invitation not found" },
      { status: 400 },
    );
  }

  if (inv.accepted_at) {
    return NextResponse.json(
      { error: "Invitation has already been redeemed" },
      { status: 400 },
    );
  }

  if (new Date(inv.expires_at).getTime() <= Date.now()) {
    return NextResponse.json(
      { error: "Invitation has expired" },
      { status: 400 },
    );
  }

  // 2. Fetch caller's profile
  const { data: profile, error: profErr } = await admin
    .from("profiles")
    .select("id, account_id, account_role, full_name, email")
    .eq("user_id", user.id)
    .maybeSingle();

  if (profErr || !profile || !profile.account_id) {
    return NextResponse.json(
      { error: "Caller has no profile or account" },
      { status: 401 },
    );
  }

  // Prevent joining account they already belong to
  if (profile.account_id === inv.account_id) {
    return NextResponse.json(
      { error: "You are already a member of this account" },
      { status: 409 },
    );
  }

  const oldAccountId = profile.account_id;

  // 3. Check current account ownership & team status
  const { data: oldAccount } = await admin
    .from("accounts")
    .select("id, owner_user_id")
    .eq("id", oldAccountId)
    .maybeSingle();

  if (oldAccount && oldAccount.owner_user_id !== user.id) {
    return NextResponse.json(
      {
        error:
          "You are already in a shared account; sign up with a different email to join this one",
      },
      { status: 409 },
    );
  }

  // Ensure current account doesn't have other members
  const { count: memberCount } = await admin
    .from("profiles")
    .select("*", { count: "exact", head: true })
    .eq("account_id", oldAccountId);

  if ((memberCount ?? 0) > 1) {
    return NextResponse.json(
      {
        error:
          "Your current account has other members; please sign up with a new email to join this team",
      },
      { status: 409 },
    );
  }

  // 4. Data-loss guard: only block if real domain data exists
  // (contacts, conversations, broadcasts, or connected whatsapp_config).
  // Note: We deliberately exclude default auto-seeded tags/pipelines from 056.
  const [
    { count: contactsCount },
    { count: convosCount },
    { count: broadcastsCount },
    { count: waConfigCount },
  ] = await Promise.all([
    admin
      .from("contacts")
      .select("*", { count: "exact", head: true })
      .eq("account_id", oldAccountId),
    admin
      .from("conversations")
      .select("*", { count: "exact", head: true })
      .eq("account_id", oldAccountId),
    admin
      .from("broadcasts")
      .select("*", { count: "exact", head: true })
      .eq("account_id", oldAccountId),
    admin
      .from("whatsapp_config")
      .select("*", { count: "exact", head: true })
      .eq("account_id", oldAccountId),
  ]);

  if (
    (contactsCount ?? 0) > 0 ||
    (convosCount ?? 0) > 0 ||
    (broadcastsCount ?? 0) > 0 ||
    (waConfigCount ?? 0) > 0
  ) {
    return NextResponse.json(
      {
        error:
          "Your account already contains real customer data or a connected WhatsApp number; sign up with a new email to join this team",
      },
      { status: 409 },
    );
  }

  // Joining deletes the personal account, so never do it while that account
  // holds money: a wallet balance or a paid plan that is still running.
  const [{ data: oldWallet }, { data: oldAcct }] = await Promise.all([
    admin.from("wallets").select("balance").eq("account_id", oldAccountId).maybeSingle(),
    admin
      .from("accounts")
      .select("subscription_status, current_period_end, plans(slug)")
      .eq("id", oldAccountId)
      .maybeSingle(),
  ]);
  const oldPlans = (oldAcct as { plans?: unknown } | null)?.plans;
  const oldPlanSlug = ((Array.isArray(oldPlans) ? oldPlans[0] : oldPlans) as { slug?: string } | undefined)?.slug;
  const paidPlanRunning =
    !!oldPlanSlug &&
    !/trial|free/i.test(oldPlanSlug) &&
    oldAcct?.subscription_status === "active" &&
    !!oldAcct?.current_period_end &&
    new Date(oldAcct.current_period_end).getTime() > Date.now();
  if (Number(oldWallet?.balance ?? 0) > 0 || paidPlanRunning) {
    return NextResponse.json(
      {
        error:
          "Your current account has a wallet balance or an active paid plan. Use those first (or contact support), or sign up with a different email to join this team.",
      },
      { status: 409 },
    );
  }

  // Seats are checked again here: several links can be out at once.
  const seats = await getSeatStatus(admin, inv.account_id);
  if (seats.full) {
    return NextResponse.json(
      { error: "This team has no free seats left. Ask the person who invited you to upgrade their plan or free up a seat." },
      { status: 403 },
    );
  }

  // Claim the invite atomically so one link can't be used by two people
  // at the same moment.
  const { data: claimed } = await admin
    .from("account_invitations")
    .update({
      accepted_at: new Date().toISOString(),
      accepted_by_user_id: user.id,
    })
    .eq("id", inv.id)
    .is("accepted_at", null)
    .select("id")
    .maybeSingle();
  if (!claimed) {
    return NextResponse.json(
      { error: "Invitation has already been redeemed" },
      { status: 400 },
    );
  }

  // 5. Transfer caller to new account
  const { error: updateProfErr } = await admin
    .from("profiles")
    .update({
      account_id: inv.account_id,
      account_role: inv.role,
    })
    .eq("user_id", user.id);

  if (updateProfErr) {
    console.error("[redeem] profile update failed:", updateProfErr);
    // Give the invite back so it can be used again.
    await admin
      .from("account_invitations")
      .update({ accepted_at: null, accepted_by_user_id: null })
      .eq("id", inv.id);
    return NextResponse.json(
      { error: "Failed to update member profile" },
      { status: 500 },
    );
  }

  // 7. Clean up the empty personal account (and any auto-seeded tags/pipelines)
  try {
    await admin.from("tags").delete().eq("account_id", oldAccountId);
    await admin.from("pipelines").delete().eq("account_id", oldAccountId);
    await admin.from("wallets").delete().eq("account_id", oldAccountId);
    await admin.from("accounts").delete().eq("id", oldAccountId);
  } catch (cleanErr) {
    console.warn("[redeem] cleanup orphan account non-fatal warning:", cleanErr);
  }

  return NextResponse.json({ ok: true, accountId: inv.account_id });
}
