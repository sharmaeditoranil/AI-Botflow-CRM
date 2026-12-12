import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { deleteNumberHistory } from '@/lib/conversations/delete-number-history';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  getOrCreateWahaSession,
  getWahaSessionStatus,
  logoutWahaSession,
} from '@/lib/waha/client';

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();

    const { data: config } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .eq('waba_id', 'waha')
      .maybeSingle();

    if (!config) {
      return NextResponse.json({ connected: false, session: null, config: null });
    }

    const sessionName = config.phone_number_id;
    const wahaSession = await getWahaSessionStatus(sessionName);

    const isWorking = wahaSession?.status === 'WORKING';
    const mePhone = wahaSession?.me?.id
      ? `+${wahaSession.me.id.replace('@c.us', '').replace('@s.whatsapp.net', '').replace(/\D/g, '')}`
      : null;

    if (isWorking && (config.status !== 'connected' || (mePhone && config.display_phone_number !== mePhone))) {
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({
          status: 'connected',
          display_phone_number: mePhone || config.display_phone_number,
          updated_at: new Date().toISOString(),
        })
        .eq('id', config.id);
    } else if (wahaSession && !isWorking && config.status === 'connected') {
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({
          status: 'disconnected',
          updated_at: new Date().toISOString(),
        })
        .eq('id', config.id);
    }

    return NextResponse.json({
      connected: isWorking,
      sessionName,
      status: wahaSession?.status || config.status,
      displayPhoneNumber: mePhone || config.display_phone_number,
      label: config.label || 'WhatsApp Web',
      configId: config.id,
      me: wahaSession?.me || null,
    });
  } catch (err: any) {
    return toErrorResponse(err);
  }
}

export async function POST() {
  try {
    const { accountId, userId } = await getCurrentAccount();

    const sessionName = `web_${accountId.replace(/-/g, '').slice(0, 12)}`;

    // Create or start the session in WAHA
    const session = await getOrCreateWahaSession(sessionName);

    // Save/update row in whatsapp_config
    const { data: existing } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id')
      .eq('account_id', accountId)
      .eq('waba_id', 'waha')
      .maybeSingle();

    if (existing) {
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({
          phone_number_id: sessionName,
          status: session?.status === 'WORKING' ? 'connected' : 'disconnected',
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
    } else {
      await supabaseAdmin().from('whatsapp_config').insert({
        account_id: accountId,
        user_id: userId,
        phone_number_id: sessionName,
        waba_id: 'waha',
        access_token: encrypt(sessionName),
        label: 'WhatsApp Web',
        status: session?.status === 'WORKING' ? 'connected' : 'disconnected',
        is_default: false,
      });
    }

    return NextResponse.json({
      success: true,
      sessionName,
      status: session?.status || 'SCAN_QR_CODE',
    });
  } catch (err: any) {
    return toErrorResponse(err);
  }
}

/**
 * DELETE /api/waha/session[?delete_history=1]
 *
 * Disconnects the account's WhatsApp Web number. With `delete_history=1`
 * (the Disconnect button) its chats are permanently deleted too; leaving
 * it out (Cancel on the QR screen) only drops the session.
 */
export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('admin');
    const deleteHistory = new URL(request.url).searchParams.get('delete_history') === '1';
    let deletedChats = 0;

    const { data: config } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, phone_number_id')
      .eq('account_id', accountId)
      .eq('waba_id', 'waha')
      .maybeSingle();

    if (config) {
      await logoutWahaSession(config.phone_number_id);
      await supabaseAdmin()
        .from('whatsapp_config')
        .update({
          status: 'disconnected',
          updated_at: new Date().toISOString(),
        })
        .eq('id', config.id);

      // After the session is gone, so no new message lands mid-delete.
      if (deleteHistory) {
        try {
          deletedChats = await deleteNumberHistory(supabaseAdmin(), accountId, config.id);
        } catch (err) {
          console.error('[waha session] history delete failed:', err);
          return NextResponse.json(
            {
              error:
                'The number was disconnected, but some chats could not be deleted. Remove the number from the list below to delete the rest.',
            },
            { status: 500 },
          );
        }
      }
    }

    return NextResponse.json({ success: true, deletedChats });
  } catch (err: any) {
    return toErrorResponse(err);
  }
}
