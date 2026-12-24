import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { engineSendText } from '@/lib/flows/meta-send';
import { generateWithAdminAi } from '@/lib/ai/admin-ai';
import { buildConversationContext } from '@/lib/ai/context';
import { detectScript, LANGUAGE_MIRROR_RULE } from '@/lib/ai/language';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { followupDateString, formatFollowupMoment, isDateOnlyFollowupHour } from '@/lib/ai/followup-time';
import { followupBlock } from '@/lib/ai/followup-guard';
import { getWhatsAppNumberForConversation } from '@/lib/whatsapp/numbers';

export async function POST(req: NextRequest) {
  try {
    const cronSecret = process.env.AUTOMATION_CRON_SECRET;
    const incomingSecret = req.headers.get('x-cron-secret');
    const isCron = !!(cronSecret && incomingSecret === cronSecret);

    let authUser: { id: string } | null = null;
    // A signed-in member may only follow up on their own account's deals;
    // the cron sweep (secret) covers every account.
    let scopeAccountId: string | null = null;

    if (!isCron) {
      const supabase = await createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      authUser = user;
      try {
        scopeAccountId = (await getCurrentAccount()).accountId;
      } catch (err) {
        return toErrorResponse(err);
      }
    }

    const body = await req.json().catch(() => ({}));
    const { dealId } = body;

    const adminDb = supabaseAdmin();
    const now = new Date();
    // Deal dates are IST calendar days, not UTC ones.
    const todayStr = followupDateString(now);

    let query = adminDb
      .from('deals')
      .select(`
        id,
        account_id,
        user_id,
        title,
        value,
        notes,
        expected_close_date,
        ai_followup_at,
        ai_followup_enabled,
        followup_instructions,
        conversation_id,
        contact:contacts(id, name, phone, wa_user_id, ai_memory, lead_status, is_opted_out, contact_tags(tags(name))),
        stage:pipeline_stages(name)
      `)
      .in('status', ['open', 'active']);

    if (scopeAccountId) {
      query = query.eq('account_id', scopeAccountId);
    }

    if (dealId) {
      query = query.eq('id', dealId);
    } else {
      // Automatic runner: deals with AI follow-up enabled that are due — at
      // the exact moment the customer asked for (ai_followup_at, 058), else
      // on/after their follow-up day, during the day (10:00–21:00 IST).
      query = query.eq('ai_followup_enabled', true);
      query = isDateOnlyFollowupHour(now)
        ? query.or(
            `ai_followup_at.lte."${now.toISOString()}",and(ai_followup_at.is.null,expected_close_date.lte.${todayStr})`,
          )
        : query.lte('ai_followup_at', now.toISOString());
    }

    // Accounts that switched automatic AI follow-ups off (Pipelines page).
    // A manual "send follow-up now" on one deal is still honoured.
    if (!dealId) {
      const { data: offRows } = await adminDb
        .from('ai_configs')
        .select('account_id')
        .eq('ai_followup_enabled', false);
      const offAccounts = (offRows ?? []).map((r: { account_id: string }) => r.account_id);
      if (offAccounts.length > 0) {
        query = query.not('account_id', 'in', `(${offAccounts.join(',')})`);
      }
    }

    const { data: deals, error } = await query.limit(25);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (!deals || deals.length === 0) {
      return NextResponse.json({ message: 'No deals pending AI follow-up.', processed: 0 });
    }

    const processedDeals = [];
    const skippedDeals: { dealId: string; reason: string }[] = [];

    for (const deal of deals) {
      const contact = deal.contact as any;
      if (!contact || !deal.account_id) continue;

      const customerName = contact.name || 'there';
      const instructions = deal.followup_instructions || '';
      const memory = contact.ai_memory || '';

      // The chat to follow up in (the deal's, else the contact's most
      // recently active one in this account).
      let convId = deal.conversation_id;
      if (!convId && contact.id) {
        const { data: existingConv } = await adminDb
          .from('conversations')
          .select('id')
          .eq('account_id', deal.account_id)
          .eq('contact_id', contact.id)
          .order('last_message_at', { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle();
        convId = existingConv?.id;
      }

      // Unsubscribed, or a closed 24h window on a Meta number → don't send
      // (and don't spend an AI call on a message that can't go out).
      const number = convId
        ? await getWhatsAppNumberForConversation<{ id: string; waba_id: string | null }>(
            adminDb,
            deal.account_id,
            convId,
            'id, waba_id',
          )
        : null;
      let lastCustomerMessageAt: string | null = null;
      if (convId && number?.waba_id !== 'waha') {
        const { data: lastIn } = await adminDb
          .from('messages')
          .select('created_at')
          .eq('conversation_id', convId)
          .eq('sender_type', 'customer')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        lastCustomerMessageAt = lastIn?.created_at ?? null;
      }
      const block = followupBlock({
        isOptedOut: contact.is_opted_out,
        tagNames: ((contact.contact_tags ?? []) as { tags: { name?: string } | null }[])
          .map((ct) => ct.tags?.name ?? '')
          .filter(Boolean),
        wabaId: number?.waba_id,
        lastCustomerMessageAt,
      });
      if (block?.kind === 'opted_out') {
        // Stop for good — the customer asked not to be messaged.
        await adminDb
          .from('deals')
          .update({
            ai_followup_enabled: false,
            ai_followup_at: null,
            notes: `${deal.notes || ''}\n[🤖 AI Follow-up stopped on ${new Date().toLocaleDateString('en-IN')}]: Customer unsubscribed`,
          })
          .eq('id', deal.id);
        skippedDeals.push({ dealId: deal.id, reason: 'unsubscribed' });
        continue;
      }
      if (block?.kind === 'window_closed') {
        // Meta would reject free text. Check again in 3 days — a reply from
        // the customer reopens the window (and the AI re-plans follow-ups).
        await adminDb
          .from('deals')
          .update({
            expected_close_date: followupDateString(new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)),
            ai_followup_at: null,
          })
          .eq('id', deal.id);
        skippedDeals.push({ dealId: deal.id, reason: 'window_closed' });
        continue;
      }

      // Read the full conversation top-to-bottom (up to 50 messages, oldest first)
      // so the AI understands the complete context and mirrors the customer's language.
      let recent: { role: string; content: string }[] = [];
      if (convId) {
        try {
          recent = await buildConversationContext(adminDb, convId, 50);
        } catch (ctxErr) {
          console.warn('[ai-followup] could not load conversation context:', ctxErr);
        }
      }
      const customerTexts = recent.filter((m) => m.role === 'user').map((m) => m.content);
      const transcript = recent
        .map((m) => `${m.role === 'user' ? 'Customer' : 'Business'}: ${m.content.slice(0, 250)}`)
        .join('\n');

      // Current IST time-of-day so morning follow-ups naturally say Good Morning
      const istHour = Number(
        new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: 'numeric',
          hour12: false,
        }).format(now),
      );
      const isMorning = istHour >= 5 && istHour < 12;
      const timeOfDayLabel = isMorning
        ? 'Morning (5 AM – 12 PM IST)'
        : istHour >= 12 && istHour < 17
          ? 'Afternoon (12 PM – 5 PM IST)'
          : istHour >= 17 && istHour < 22
            ? 'Evening (5 PM – 10 PM IST)'
            : 'Night';

      // Personalized, ultra-short human-like AI follow-up using Admin Master AI key
      let followUpText = '';
      try {
        const aiPrompt = `Read the ENTIRE WhatsApp chat below from top to bottom, then write ONE ultra-short, natural human follow-up message.

Current Time (IST): ${timeOfDayLabel}
Customer Name: ${customerName}
Context / Memory: ${memory || 'General inquiry'}
${instructions ? `Note: ${instructions}\n` : ''}${deal.ai_followup_at ? `Requested timing: customer asked to be contacted at ${formatFollowupMoment(new Date(deal.ai_followup_at))} (now).\n` : ''}
Full conversation (oldest to newest):
${transcript || '(no messages yet)'}

Language: ${LANGUAGE_MIRROR_RULE}

STRICT RULES:
1. Sound 100% like a real human texting casually on WhatsApp — NEVER like a bot, salesperson, or customer-support template.
2. ULTRA-SHORT ONLY: Write ONLY 1 short line (2 to 10 words maximum). NEVER write 2+ sentences or long paragraphs.
3. ${
          isMorning
            ? 'Because it is MORNING right now: start with a simple "Good morning" (or "गुड मॉर्निंग" if Devanagari). If there is a clear pending point from the chat above, add just 2–5 casual words about it (e.g. "Good morning, demo ka kya socha?" or "Good morning sir, koi update?"). If nothing specific is pending, just a simple 2–3 word greeting like "Good morning 🙏" or "Good morning sir" is perfect.'
            : 'Greet briefly or jump straight in with 2–8 casual words tied to the last chat topic (e.g. "Hi, kal ki baat pe koi update?", "Namaste sir, baat ho sakti hai?", "Hello, kya decide hua?").'
        }
4. NEVER use robotic filler like "Hope you're having a great day", "Just following up regarding your inquiry", "Please let us know if you have any questions", or "We're here to help".
5. Use at most 0 or 1 subtle emoji (like 🙏). No quotes, no placeholders. Output ONLY the WhatsApp message text.`;

        const rawAi = await generateWithAdminAi(aiPrompt, {
          systemPrompt:
            "You are a real human business owner sending a quick, casual 1-line WhatsApp text. Always mirror the customer's exact language and script. Maximum 1 short line (2-10 words).",
          maxTokens: 55,
        });

        // Clean accidental quotes or multi-line padding
        if (rawAi) {
          followUpText = rawAi
            .trim()
            .replace(/^["'“”]+|["'“”]+$/g, '')
            .split(/\r?\n/)[0]
            .trim();
        }
      } catch (aiErr) {
        console.warn('[ai-followup] generateWithAdminAi notice, using smart fallback:', aiErr);
      }

      if (!followUpText) {
        // Ultra-short human fallback matching script & time of day
        const hindi = detectScript(customerTexts) === 'devanagari';
        if (isMorning) {
          followUpText = hindi ? 'गुड मॉर्निंग 🙏' : 'Good morning 🙏';
        } else {
          followUpText = hindi ? 'नमस्ते जी, कोई अपडेट?' : 'Hi, koi update?';
        }
      }

      // Send message to WhatsApp via engineSendText or fallback to message row
      let sentToWhatsApp = false;
      if (convId) {
        try {
          await engineSendText({
            accountId: deal.account_id,
            userId: deal.user_id || authUser?.id,
            conversationId: convId,
            contactId: contact.id,
            text: followUpText,
            aiGenerated: true,
          });
          sentToWhatsApp = true;
        } catch (sendErr) {
          console.warn('[ai-followup] WhatsApp API send fallback to DB message row:', sendErr);
          await adminDb.from('messages').insert({
            conversation_id: convId,
            sender_type: 'bot',
            content_type: 'text',
            content_text: followUpText,
            ai_generated: true,
            status: 'failed',
          });
        }
      }

      // Roll next follow-up date by 3 days so agent / AI doesn't spam customer
      const nextDateStr = followupDateString(new Date(Date.now() + 3 * 24 * 60 * 60 * 1000));

      const noteEntry = `\n[🤖 AI Follow-up sent on ${new Date().toLocaleDateString('en-IN')}]: "${followUpText}"`;
      const updatedNotes = (deal.notes || '') + noteEntry;

      await adminDb
        .from('deals')
        .update({
          notes: updatedNotes,
          expected_close_date: nextDateStr,
          // The customer's requested moment has been honoured.
          ai_followup_at: null,
        })
        .eq('id', deal.id);

      // Sync to contact_notes
      if (contact.id) {
        await adminDb.from('contact_notes').insert({
          contact_id: contact.id,
          account_id: deal.account_id,
          user_id: deal.user_id || authUser?.id,
          note_text: `🤖 AI Follow-up sent: "${followUpText}"`,
        });
      }

      processedDeals.push({
        dealId: deal.id,
        contactName: customerName,
        phone: contact.phone,
        message: followUpText,
        sentToWhatsApp,
        nextFollowup: nextDateStr,
      });
    }

    return NextResponse.json({
      success: true,
      processed: processedDeals.length,
      deals: processedDeals,
      skipped: skippedDeals,
    });
  } catch (err: any) {
    console.error('AI Followup error:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
