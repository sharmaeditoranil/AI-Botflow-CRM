import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  fetchRazorpayOrder,
  getRazorpayCredentials,
  verifyRazorpayPaymentSignature,
} from '@/lib/billing/razorpay';
import { creditWalletBalance } from '@/lib/billing/wallet';
import { GST_RATE, roundPaise } from '@/lib/billing/gst';

function getAdminSupabase() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('account_id, account_role')
      .eq('user_id', user.id)
      .maybeSingle();

    if (!profile?.account_id) {
      return NextResponse.json({ error: 'No account associated with user.' }, { status: 400 });
    }

    const body = await req.json();
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return NextResponse.json({ error: 'Missing payment verification details.' }, { status: 400 });
    }

    const { keySecret } = await getRazorpayCredentials();
    if (!keySecret) {
      return NextResponse.json({ error: 'Gateway configuration error.' }, { status: 500 });
    }

    const isValid = verifyRazorpayPaymentSignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
      secret: keySecret,
    });

    if (!isValid) {
      return NextResponse.json({ error: 'Payment signature verification failed.' }, { status: 400 });
    }

    // Credit what the order was for — read from Razorpay, never from the
    // request (which could claim any amount).
    const order = await fetchRazorpayOrder(razorpay_order_id);
    if (!order) {
      return NextResponse.json(
        { error: 'Could not confirm the order with Razorpay. Your payment is safe — please retry in a minute.' },
        { status: 503 },
      );
    }
    const notes = order.notes;
    if (notes.accountId !== profile.account_id || notes.purpose !== 'wallet_topup') {
      return NextResponse.json({ error: 'This order does not belong to your account.' }, { status: 400 });
    }
    const accountId = profile.account_id;

    // One payment credits the wallet once (a repeated verify is a no-op).
    const adminDb = getAdminSupabase();
    const { data: alreadyCredited } = await adminDb
      .from('wallet_transactions')
      .select('id')
      .eq('account_id', accountId)
      .eq('reference_id', razorpay_payment_id)
      .limit(1)
      .maybeSingle();
    if (alreadyCredited) {
      return NextResponse.json({ success: true, alreadyCredited: true });
    }

    const totalPaid = roundPaise(order.amount / 100);
    const noteTopup = Number(notes.topupAmount);
    const creditAmount = Number.isFinite(noteTopup) && noteTopup > 0
      ? roundPaise(noteTopup)
      : roundPaise(totalPaid / (1 + GST_RATE / 100));
    const taxableAmount = creditAmount;
    const gstAmount = roundPaise(totalPaid - taxableAmount);
    const businessName = notes.businessName || '';
    const gstNumber = notes.gstNumber || '';
    const billingAddress = notes.billingAddress || '';
    const billingState = notes.billingState || '';

    // 1. Credit wallet balance
    const creditResult = await creditWalletBalance({
      accountId,
      amount: creditAmount,
      referenceType: 'razorpay_recharge',
      referenceId: razorpay_payment_id,
      description: `Wallet recharge via Razorpay (${razorpay_payment_id})`,
      metadata: {
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        taxableAmount,
        gstAmount,
      },
    });

    if (!creditResult.success) {
      return NextResponse.json(
        { error: creditResult.error || 'Failed to update wallet balance.' },
        { status: 500 }
      );
    }

    // 2. Create GST Invoice Record
    const adminSupabase = getAdminSupabase();
    const now = new Date();
    const invoiceNumber = `WAL-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${Math.floor(1000 + Math.random() * 9000)}`;


    try {
      await adminSupabase.from('invoices').insert({
        account_id: accountId,
        subscription_id: null,
        amount: totalPaid,
        currency: 'INR',
        status: 'paid',
        gateway_payment_id: razorpay_payment_id,
        gateway_invoice_id: razorpay_order_id,
        invoice_number: invoiceNumber,
        taxable_amount: taxableAmount,
        gst_rate: GST_RATE,
        gst_amount: gstAmount,
        business_name: businessName || null,
        gst_number: gstNumber || null,
        billing_address: billingAddress || null,
        billing_state: billingState || null,
      });
    } catch (invErr) {
      console.warn('[Wallet] Could not insert invoice:', invErr);
    }

    return NextResponse.json({
      success: true,
      newBalance: creditResult.newBalance,
      invoiceNumber,
      message: `₹${creditAmount.toLocaleString()} added to your wallet successfully!`,
    });
  } catch (err: any) {
    console.error('[API /api/wallet/topup/verify] Error:', err);
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
  }
}
