import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  getMetaAppCredentials,
  exchangeCodeForAccessToken,
  subscribeWabaToApp,
  fetchSharedNumbers,
  getWabasFromToken,
  attachCreditLineToWaba,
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

/**
 * GET: Returns public Meta App ID and Config ID for initializing the Embedded Signup popup.
 */
export async function GET() {
  const { appId, configId } = await getMetaAppCredentials();
  return NextResponse.json({
    appId: appId || null,
    configId: configId || null,
    isConfigured: !!(appId && configId),
    coexistenceSupported: true,
  });
}

/**
 * POST: Exchanges code, fetches WABA/phone, subscribes apps, and saves into whatsapp_config.
 */
export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Get user's account_id and check admin role
  const { data: profile } = await supabase
    .from('profiles')
    .select('account_id, account_role')
    .eq('user_id', user.id)
    .maybeSingle();

  if (!profile?.account_id) {
    return NextResponse.json({ error: 'No account associated with user.' }, { status: 400 });
  }

  if (profile.account_role !== 'owner' && profile.account_role !== 'admin') {
    return NextResponse.json({ error: 'Only admins and owners can connect WhatsApp.' }, { status: 403 });
  }

  const body = await req.json();
  const {
    code,
    wabaId: inputWabaId,
    phoneNumberId: inputPhoneId,
    coexistence: inputCoex,
  } = body;

  if (!code) {
    return NextResponse.json({ error: 'Authorization code is required.' }, { status: 400 });
  }

  const { appId, appSecret } = await getMetaAppCredentials();

  if (!appId || !appSecret) {
    return NextResponse.json(
      {
        error:
          'Meta App is not configured yet. Please configure Meta App ID and Secret in Super-Admin settings.',
      },
      { status: 500 }
    );
  }

  // 1. Exchange code for access token
  const tokenRes = await exchangeCodeForAccessToken(code, appId, appSecret);
  if ('error' in tokenRes) {
    return NextResponse.json({ error: tokenRes.error }, { status: 400 });
  }

  const accessToken = tokenRes.accessToken;
  let wabaId = inputWabaId;
  let phoneNumberId = inputPhoneId;
  let displayPhoneNumber = '';

  const adminSupabase = getAdminSupabase();

  // 2. If the popup didn't report the phone number, look it up — and ask
  // the user when there are several, rather than guess.
  if (!phoneNumberId) {
    const wabaIds: string[] = wabaId ? [wabaId] : await getWabasFromToken(accessToken, appId, appSecret);
    const numbers = await fetchSharedNumbers(wabaIds, accessToken);
    const selected = onlyNumber(numbers);
    if (!selected && numbers.length > 1) {
      const res = NextResponse.json(
        { error: 'Choose which WhatsApp number to connect.', code: 'choose_number' },
        { status: 409 }
      );
      res.cookies.set(
        PENDING_NUMBER_COOKIE,
        sealPendingNumber({
          accountId: profile.account_id,
          accessToken,
          wabaIds,
          coexistence: Boolean(inputCoex),
        }),
        pendingNumberCookieOptions
      );
      return res;
    }
    if (selected) {
      phoneNumberId = selected.id;
      wabaId = selected.wabaId;
      displayPhoneNumber = selected.display_phone_number;
    }
  } else if (!wabaId) {
    wabaId = (await getWabasFromToken(accessToken, appId, appSecret))[0];
  }

  if (!phoneNumberId) {
    return NextResponse.json(
      {
        error:
          'Could not resolve a WhatsApp Phone Number ID for this account. Ensure you selected a phone number during Embedded Signup.',
      },
      { status: 400 }
    );
  }

  // 3. Subscribe WABA to tech provider app & attach master Extended Credit Line
  if (wabaId) {
    await subscribeWabaToApp(wabaId, accessToken);
    try {
      await attachCreditLineToWaba(wabaId);
    } catch (creditErr) {
      console.warn('[Meta Embedded] Credit line attach warning (non-blocking):', creditErr);
    }
  }

  // 4. Encrypt access token
  const encryptedToken = encrypt(accessToken);

  // 5. Save to whatsapp_config using admin client to ensure bypass of any RLS ambiguity
  const isCoexistence = Boolean(inputCoex);

  const saved = await saveConnectedNumber(adminSupabase, {
    accountId: profile.account_id,
    userId: user.id,
    phoneNumberId,
    wabaId: wabaId || null,
    encryptedAccessToken: encryptedToken,
    coexistence: isCoexistence,
    displayPhoneNumber: displayPhoneNumber || null,
  });

  if (!saved.ok) {
    console.error('[Meta Embedded] Error saving whatsapp_config:', saved.message);
    return NextResponse.json(
      {
        error:
          saved.code === 'db_error'
            ? `Database error saving WhatsApp configuration: ${saved.message}`
            : saved.message,
        code: saved.code,
      },
      { status: saved.code === 'db_error' ? 500 : saved.code === 'claimed' ? 409 : 403 }
    );
  }

  return NextResponse.json({
    success: true,
    message: isCoexistence
      ? 'WhatsApp Business Account connected successfully with Coexistence mode! (Mobile App & CRM Panel active)'
      : 'WhatsApp Business Account connected successfully via Meta Embedded Signup!',
    wabaId,
    phoneNumberId,
    displayPhoneNumber,
    coexistence: isCoexistence,
  });
}
