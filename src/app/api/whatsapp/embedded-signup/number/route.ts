import { NextRequest, NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { encrypt } from '@/lib/whatsapp/encryption';
import { fetchSharedNumbers, subscribeWabaToApp } from '@/lib/whatsapp/meta-embedded';
import {
  openPendingNumber,
  PENDING_NUMBER_COOKIE,
  pendingNumberCookieOptions,
} from '@/lib/whatsapp/pending-number';
import { saveConnectedNumber } from '@/lib/whatsapp/save-connected-number';

const EXPIRED = 'This connection has expired. Please connect WhatsApp again.';

/** GET: the numbers shared in the signup that is waiting for a choice. */
export async function GET(req: NextRequest) {
  try {
    const { accountId } = await requireRole('admin');
    const pending = openPendingNumber(req.cookies.get(PENDING_NUMBER_COOKIE)?.value, accountId);
    if (!pending) return NextResponse.json({ error: EXPIRED }, { status: 410 });

    const numbers = await fetchSharedNumbers(pending.wabaIds, pending.accessToken);
    const { data } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('phone_number_id')
      .eq('account_id', accountId);
    const connected = new Set((data ?? []).map((r: { phone_number_id: string }) => r.phone_number_id));
    return NextResponse.json({
      numbers: numbers.map((n) => ({
        id: n.id,
        phone: n.display_phone_number,
        name: n.verified_name ?? '',
        connected: connected.has(n.id),
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** POST { phoneNumberId }: connect the chosen number. */
export async function POST(req: NextRequest) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const pending = openPendingNumber(req.cookies.get(PENDING_NUMBER_COOKIE)?.value, accountId);
    if (!pending) return NextResponse.json({ error: EXPIRED }, { status: 410 });

    const { phoneNumberId } = await req.json().catch(() => ({}));
    const numbers = await fetchSharedNumbers(pending.wabaIds, pending.accessToken);
    const chosen = numbers.find((n) => n.id === phoneNumberId);
    if (!chosen) {
      return NextResponse.json({ error: 'Choose one of the numbers in the list.' }, { status: 400 });
    }

    const saved = await saveConnectedNumber(supabaseAdmin(), {
      accountId,
      userId,
      phoneNumberId: chosen.id,
      wabaId: chosen.wabaId,
      encryptedAccessToken: encrypt(pending.accessToken),
      coexistence: pending.coexistence,
      displayPhoneNumber: chosen.display_phone_number,
    });
    if (!saved.ok) {
      const dbError = saved.code === 'db_error';
      if (dbError) console.error('[Meta Embedded] Error saving whatsapp_config:', saved.message);
      return NextResponse.json(
        { error: dbError ? 'Failed to save WhatsApp configuration.' : saved.message, code: saved.code },
        { status: dbError ? 500 : saved.code === 'claimed' ? 409 : 403 }
      );
    }

    await subscribeWabaToApp(chosen.wabaId, pending.accessToken);

    const res = NextResponse.json({ success: true, phone: chosen.display_phone_number });
    res.cookies.set(PENDING_NUMBER_COOKIE, '', { ...pendingNumberCookieOptions, maxAge: 0 });
    return res;
  } catch (err) {
    return toErrorResponse(err);
  }
}
