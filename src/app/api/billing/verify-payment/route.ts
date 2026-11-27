import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { GST_RATE, roundPaise } from '@/lib/billing/gst';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  fetchRazorpayOrder,
  getRazorpayCredentials,
  verifyRazorpayPaymentSignature,
} from '@/lib/billing/razorpay';

function getAdminSupabase() {
  return createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (!profile?.account_id) {
    return NextResponse.json({ error: 'No account associated with user.' }, { status: 400 });
  }

  const body = await req.json();
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return NextResponse.json({ error: 'Missing required payment verification parameters.' }, { status: 400 });
  }

  const { keySecret } = await getRazorpayCredentials();

  if (!keySecret) {
    return NextResponse.json({ error: 'Gateway configuration error.' }, { status: 500 });
  }

  // Verify signature
  const isValid = verifyRazorpayPaymentSignature({
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
    secret: keySecret,
  });

  if (!isValid) {
    return NextResponse.json({ error: 'Payment signature verification failed.' }, { status: 400 });
  }

  // Plan, cycle and amounts come from the order our server created — never
  // from the browser (which could claim a bigger plan or other figures).
  const order = await fetchRazorpayOrder(razorpay_order_id);
  if (!order) {
    return NextResponse.json(
      { error: 'Could not confirm the order with Razorpay. Your payment is safe — please retry in a minute.' },
      { status: 503 },
    );
  }
  const notes = order.notes;
  if (notes.accountId !== profile.account_id || !notes.planId) {
    return NextResponse.json({ error: 'This order does not belong to your account.' }, { status: 400 });
  }
  const planId = notes.planId;
  const billingCycle = notes.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const businessName = notes.businessName || '';
  const gstNumber = notes.gstNumber || '';
  const billingAddress = notes.billingAddress || '';
  const billingState = notes.billingState || '';
  const couponCode = notes.couponCode || '';
  const gstRate = GST_RATE;

  const adminSupabase = getAdminSupabase();
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setDate(periodEnd.getDate() + (billingCycle === 'yearly' ? 365 : 30));

  // Invoice figures to the paisa: as recorded on the order, else derived
  // from the amount Razorpay actually charged.
  const totalPaid = roundPaise(order.amount / 100);
  const noteTaxable = Number(notes.taxableAmount);
  const calculatedTaxable = Number.isFinite(noteTaxable) && notes.taxableAmount
    ? roundPaise(noteTaxable)
    : roundPaise(totalPaid / (1 + GST_RATE / 100));
  const calculatedGst = roundPaise(totalPaid - calculatedTaxable);

  const invoiceNumber = `INV-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${Math.floor(1000 + Math.random() * 9000)}`;

  // If a coupon code was used, increment redemptions_count and record redemption for one-time enforcement
  if (couponCode && typeof couponCode === 'string') {
    try {
      const { data: cp } = await adminSupabase
        .from('coupons')
        .select('id, code, redemptions_count')
        .eq('code', couponCode.trim().toUpperCase())
        .maybeSingle();

      if (cp) {
        await adminSupabase
          .from('coupons')
          .update({ redemptions_count: (cp.redemptions_count || 0) + 1 })
          .eq('id', cp.id);

        // Record in audit_logs to guarantee one-time use per account/user
        await adminSupabase.from('audit_logs').insert({
          action: 'coupon_redeemed',
          target_type: 'coupon',
          target_id: cp.id,
          actor_user_id: user.id,
          details: {
            coupon_id: cp.id,
            coupon_code: cp.code,
            account_id: profile.account_id,
            user_id: user.id,
            order_id: razorpay_order_id,
            payment_id: razorpay_payment_id,
            amount: totalPaid,
            redeemed_at: new Date().toISOString(),
          },
        });

        // Also record in dedicated coupon_redemptions table
        try {
          await adminSupabase.from('coupon_redemptions').insert({
            coupon_id: cp.id,
            account_id: profile.account_id,
            user_id: user.id,
            order_id: razorpay_order_id,
          });
        } catch {
          // Fallback to audit_logs if table not yet migrated
        }
      }
    } catch (cpErr) {
      console.warn('Could not record coupon redemption:', cpErr);
    }
  }

  // 1. Update account (including GST details if provided)
  const accountUpdate: Record<string, any> = {
    plan_id: planId,
    subscription_status: 'active',
    current_period_end: periodEnd.toISOString(),
    trial_ends_at: null,
    gateway_subscription_id: razorpay_payment_id,
  };

  if (businessName) accountUpdate.business_name = businessName;
  if (gstNumber) accountUpdate.gst_number = gstNumber;
  if (billingAddress) accountUpdate.billing_address = billingAddress;
  if (billingState) accountUpdate.billing_state = billingState;

  await adminSupabase
    .from('accounts')
    .update(accountUpdate)
    .eq('id', profile.account_id);

  // 2. Record subscription
  const { data: sub } = await adminSupabase
    .from('subscriptions')
    .insert({
      account_id: profile.account_id,
      plan_id: planId,
      gateway: 'razorpay',
      gateway_subscription_id: razorpay_payment_id,
      status: 'active',
      billing_cycle: billingCycle,
      current_period_start: now.toISOString(),
      current_period_end: periodEnd.toISOString(),
    })
    .select('id')
    .single();

  // 3. Create invoice record with full GST details
  const invoiceData: Record<string, any> = {
    account_id: profile.account_id,
    subscription_id: sub?.id || null,
    amount: totalPaid,
    currency: 'INR',
    status: 'paid',
    gateway_payment_id: razorpay_payment_id,
    gateway_invoice_id: razorpay_order_id,
    invoice_number: invoiceNumber,
    taxable_amount: calculatedTaxable,
    gst_rate: gstRate,
    gst_amount: calculatedGst,
    business_name: businessName || null,
    gst_number: gstNumber || null,
    billing_address: billingAddress || null,
    billing_state: billingState || null,
  };

  // The Razorpay webhook may have recorded this payment already: complete
  // that invoice with the GST details instead of adding a duplicate.
  const { data: existingInvoice } = await adminSupabase
    .from('invoices')
    .select('id')
    .eq('gateway_payment_id', razorpay_payment_id)
    .limit(1)
    .maybeSingle();

  // Safe insert in case columns are not yet migrated
  try {
    if (existingInvoice) {
      await adminSupabase.from('invoices').update(invoiceData).eq('id', existingInvoice.id);
    } else {
      await adminSupabase.from('invoices').insert(invoiceData);
    }
  } catch (invErr) {
    console.warn('Fallback invoice insert without extended columns:', invErr);
    await adminSupabase.from('invoices').insert({
      account_id: profile.account_id,
      subscription_id: sub?.id || null,
      amount: totalPaid,
      currency: 'INR',
      status: 'paid',
      gateway_payment_id: razorpay_payment_id,
      gateway_invoice_id: razorpay_order_id,
    });
  }

  return NextResponse.json({
    success: true,
    invoiceNumber,
    message: 'Payment verified and plan activated successfully!',
  });
}
