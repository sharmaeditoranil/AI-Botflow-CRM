import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  getMetaAppCredentials,
  exchangeCodeForAccessToken,
  subscribeWabaToApp,
  fetchSharedNumbers,
  getWabasFromToken,
} from '@/lib/whatsapp/meta-embedded';
import { encrypt } from '@/lib/whatsapp/encryption';
import { onlyNumber, saveConnectedNumber } from '@/lib/whatsapp/save-connected-number';
import {
  PENDING_NUMBER_COOKIE,
  pendingNumberCookieOptions,
  sealPendingNumber,
} from '@/lib/whatsapp/pending-number';

function getAdminSupabase() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  const error = searchParams.get('error') || searchParams.get('error_description');

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://dash.aibotflow.in';

  if (error) {
    console.error('[Meta Embedded Callback] Error from Meta:', error);
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent(error)}`
    );
  }

  if (!code) {
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent('No authorization code provided by Meta.')}`
    );
  }

  const adminSupabase = getAdminSupabase();

  // Resolve user & account, and coexistence mode from state
  let targetAccountId: string | null = null;
  let targetUserId: string | null = null;
  let isCoexistence = false;

  if (state) {
    const parts = state.split(':');
    if (parts[0]) targetAccountId = parts[0];
    if (parts[1]) targetUserId = parts[1] || null;
    if (parts[2] === 'coex') isCoexistence = true;
  }

  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (user) {
      targetUserId = user.id;
      const { data: profile } = await adminSupabase
        .from('profiles')
        .select('account_id')
        .eq('user_id', user.id)
        .maybeSingle();

      if (profile?.account_id) {
        targetAccountId = profile.account_id;
      }
    }
  } catch (err) {
    console.warn('[Meta Embedded Callback] Cookie auth check error:', err);
  }

  if (!targetAccountId || !targetUserId) {
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent('Could not identify user session. Please log in again.')}`
    );
  }

  const { appId, appSecret } = await getMetaAppCredentials();

  if (!appId || !appSecret) {
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent('Meta App credentials are not configured in platform settings.')}`
    );
  }

  // 1. Exchange code for access token (must pass the same redirect_uri used in the OAuth dialog)
  const redirectUri = `${baseUrl}/api/whatsapp/embedded-signup/callback`;
  const tokenRes = await exchangeCodeForAccessToken(code, appId, appSecret, redirectUri);
  if ('error' in tokenRes) {
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent(tokenRes.error)}`
    );
  }

  const accessToken = tokenRes.accessToken;

  // 2. Every number the user shared with us
  const wabaIds = await getWabasFromToken(accessToken, appId, appSecret);
  const numbers = await fetchSharedNumbers(wabaIds, accessToken);
  const selected = onlyNumber(numbers);

  // 3. Several numbers: Meta doesn't tell us which one was picked, so ask
  if (!selected && numbers.length > 1) {
    const res = NextResponse.redirect(`${baseUrl}/settings?tab=whatsapp&choose_number=true`);
    res.cookies.set(
      PENDING_NUMBER_COOKIE,
      sealPendingNumber({ accountId: targetAccountId, accessToken, wabaIds, coexistence: isCoexistence }),
      pendingNumberCookieOptions,
    );
    return res;
  }

  const phoneNumberId = selected?.id ?? null;
  const wabaId = selected?.wabaId ?? null;
  const displayPhoneNumber = selected?.display_phone_number ?? '';
  if (wabaId) await subscribeWabaToApp(wabaId, accessToken);

  if (!phoneNumberId) {
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent('Could not find a WhatsApp Phone Number in your Meta account.')}`
    );
  }

  // 4. Save to whatsapp_config (adds a number or reconnects one — 057)
  const encryptedToken = encrypt(accessToken);
  const saved = await saveConnectedNumber(adminSupabase, {
    accountId: targetAccountId,
    userId: targetUserId,
    phoneNumberId,
    wabaId,
    encryptedAccessToken: encryptedToken,
    coexistence: isCoexistence,
    displayPhoneNumber: displayPhoneNumber || null,
  });

  if (!saved.ok) {
    console.error('[Meta Embedded Callback] DB save error:', saved.message);
    const message =
      saved.code === 'db_error' ? 'Failed to save WhatsApp configuration to database.' : saved.message;
    return NextResponse.redirect(
      `${baseUrl}/settings?tab=whatsapp&error=${encodeURIComponent(message)}`
    );
  }

  return NextResponse.redirect(
    `${baseUrl}/settings?tab=whatsapp&connected=true&coex=${isCoexistence ? 'true' : 'false'}&phone=${encodeURIComponent(displayPhoneNumber)}`
  );
}
