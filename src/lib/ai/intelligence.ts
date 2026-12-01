// ============================================================
// AI Agent Superpowers:
// 1. Conversation Memory (Customer Profile & Long-term Context)
// 2. Lead Qualification (Automated Status & Intent Scoring)
// 3. Follow-up Intelligence (Auto-Tagging & Auto-Unsubscribe / Opt-Out)
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiConfig } from './types';
import { engineSendText } from '@/lib/flows/meta-send';
import { generateWithAdminAi } from './admin-ai';
import { findAndMergeOrCreateDeal, findExistingDealsForCustomer } from '@/lib/pipelines/deal-merger';
import { ensureDefaultPipelineForAccount } from '@/lib/pipelines/default-pipeline';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import { isSystemProtectedTag } from '@/lib/tags/system-tags';
import {
  acceptFollowupAt,
  followupDateString,
  formatFollowupMoment,
  parseFollowupFromText,
} from './followup-time';

export interface OptOutCheckResult {
  optedOut: boolean;
  reason?: string;
}

/** Regex patterns for detecting explicit opt-out / stop-messaging in Hindi, Hinglish & English */
const DEFAULT_OPTOUT_REGEXES = [
  /(?:nahi|nhi|नहीं|नही)\s*(?:chahiye|chahie|lena\s*hai|चाहिए|लेना\s*है)/i,
  /^\s*(?:stop|unsubscribe|opt[\s-]?out)\s*[.!]*$/i,
  /\b(?:unsubscribe|opt[\s-]?out|stop\s+(?:messaging|messages|texting|sending|calling|this|all|it))\b/i,
  /(?:mat\s*bhejo|message\s*mat\s*karo|msg\s*mat\s*karo|text\s*mat\s*karo|call\s*mat\s*karo|pareshan\s*mat\s*karo|disturb\s*mat\s*karo|मत\s*भेजो|मैसेज\s*मत\s*करो|कॉल\s*मत\s*करो|परेशान\s*मत\s*करो)/i,
  /\b(?:don'?t|do\s*not|dont)\s*(?:message|text|send|bother|call|contact|disturb)\b/i,
  /(?:not\s*interested|no\s*thanks?|no\s*thank\s*you|नॉट\s*इंटरेस्टेड|नो\s*थैंक्स)/i,
  /(?:number|नंबर)\s*(?:hatao|hata\s*do|delete\s*karo|remove\s*karo|हटाओ|हटा\s*दो)|(?:remove\s*my\s*number|delete\s*my\s*number)/i,
  /(?:(?:bar[\s-]*bar|baar[\s-]*baar|बार[\s-]*बार).*(?:bhej|msg|message|call|pareshan|kyu|kyun|भेज|मैसेज|कॉल|परेशान|क्यों)|(?:kyu|kyun|क्यों)\s*(?:bar[\s-]*bar|baar[\s-]*baar|बार[\s-]*बार)?\s*(?:msg|message|मैसेज)?\s*(?:bhej\s*rah|भेज\s*रह))/i,
];

/**
 * Strict patterns for genuine "Not Interested" auto-tagging.
 * Intentionally excludes casual "no" / "nahi" / "nehi" replies, technical
 * issues ("login nhi ho raha", "run don't"), pricing questions ("free nahi hai"),
 * phone numbers ("my no is..."), and temporary unavailability ("aaj class nhi kar pa raha").
 */
const EXPLICIT_NOT_INTERESTED_PATTERNS: RegExp[] = [
  // Direct English / Hinglish / Hindi disinterest
  /\bnot\s*int(?:e)?rested\b/i,
  /\bno\s*int(?:e)?rest\b/i,
  /(?:नॉट\s*इंटरेस्टेड|इंटरेस्ट\s*नहीं|इंटरेस्टेड\s*नहीं|दिलचस्पी\s*नहीं|रुचि\s*नहीं)/i,
  /\bno\s+thanks?\b|\bno\s+thank\s*you\b|नो\s*थैंक्स/i,
  /\b(?:i\s*)?(?:don'?t|do\s*not|dont)\s*(?:want|need)\s*(?:this|it|to\s*join|to\s*learn|any|the\s*(?:course|class|service|plan))?/i,
  /\b(?:not\s*required|not\s*needed|no\s*need\s*(?:right\s*now|thanks?|sir|ji|bro|for\s*this)?)\b/i,

  // Explicit Hindi / Hinglish refusal to learn, buy, join, or take the offer
  /(?:nahi|nhi|nai|na|नहीं|नही)\s*(?:sikhna|seekhna|chahiye|chahie|lena|kharidna|khareedna|सीखना|चाहिए|लेना|खरीदना)/i,
  /(?:sikhna|seekhna|chahiye|lena|सीखना|चाहिए|लेना)\s*(?:nahi|nhi|नहीं|नही)\s*(?:hai|h|है)?/i,
  /(?:course|class|workshop|webinar|training|batch|कोर्स|क्लास|बैच)\s*(?:nahi|nhi|नहीं|नही)\s*(?:karna|karni|krna|krni|join\s*karna|lena|करना|करनी|लेना)(?!\s*(?:pa|paa|पा))/i,
  /(?:join|enroll|admission|जॉइन|एडमिशन)\s*(?:nahi|nhi|नहीं|नही)\s*(?:karna|krna|lena|करना|लेना)(?!\s*(?:pa|paa|पा))/i,
  /(?:mujhe|mjhe|hume|hame|मुझे|हमें)\s*(?:nahi|nhi|नहीं|नही)\s*(?:chahiye|lena|sikhna|seekhna|karna|चाहिए|लेना|सीखना|करना)/i,

  // Annoyance at repeated messages / opt-out / stop messaging
  /(?:bar[\s-]*bar|baar[\s-]*baar|बार[\s-]*बार)\s*(?:kyu|kyun|क्यों)?\s*(?:msg|message|whatsapp|call|मैसेज|कॉल)?\s*(?:mat\s*bhejo|mat\s*karo|bhej\s*rah|kar\s*rah|भेज\s*रह|मत\s*भेजो|मत\s*करो)/i,
  /(?:kyu|kyun|क्यों)\s*(?:bar[\s-]*bar|baar[\s-]*baar|बार[\s-]*बार)?\s*(?:itne|itna|faltu|फालतू)?\s*(?:msg|message|मैसेज)?\s*(?:bhej\s*rah|भेज\s*रह|कर\s*रह)/i,
  /(?:faltu|फालतू|bekar|बेकार)\s*(?:msg|message|मैसेज)/i,
  /(?:mat\s*bhejo|मत\s*भेजो|message\s*mat\s*karo|msg\s*mat\s*karo|text\s*mat\s*karo|call\s*mat\s*karo|pareshan\s*mat\s*karo|disturb\s*mat\s*karo|मैसेज\s*मत\s*करो|कॉल\s*मत\s*करो|परेशान\s*मत\s*करो)/i,
  /(?:don'?t|do\s*not|dont)\s*(?:message|msg|text|send|bother|call|contact|disturb)\b/i,
  /\b(?:stop\s+(?:messaging|messages|sending|texting|calling|bothering|this|all)|unsubscribe|opt[\s-]?out|leave\s*me\s*alone)\b/i,
  /^\s*(?:stop|unsubscribe|opt[\s-]?out)\s*[.!]*$/i,
  /(?:ai|bot|msg|message|मैसेज)\s*(?:band|bnd|बंद)\s*(?:karo|kr\s*do|kar\s*do|करो|कर\s*दो)/i,
  /(?:number|नंबर)\s*(?:hatao|hata\s*do|delete|remove|हटाओ|हटा\s*दो)|(?:remove|delete)\s*(?:my|this)?\s*(?:number|me)\b/i,
  /(?:wrong\s*number|galat\s*number|गलत\s*नंबर|block\s*(?:kar|kr)|ब्लॉक\s*कर|\bspam\b)/i,
];

/**
 * Phrases that look negative superficially but are NOT "Not Interested"
 * (technical issues, inability to attend right now, pricing queries, casual polite phrases).
 */
const FALSE_POSITIVE_NEGATIVE_GUARD =
  /(?:login|log\s*in|link|open|khul|chal|play|download|connect|server|network|video|audio|recording|payment|pay|otp|code|password|app|portal)\s*(?:nahi|nhi|nai|not|नहीं|नही)|(?:join\s*(?:nahi|nhi|nai|not|नहीं|नही)\s*(?:ho|kr\s*pa|kar\s*pa|हो|कर\s*पा))|(?:nahi|nhi|नहीं|नही)\s*(?:ho\s*raha|ho\s*rha|ho\s*paya|khul|chal|aa\s*raha|mila|mil\s*raha|kar\s*pa\s*r|kr\s*pa\s*r|हो\s*रहा|खुल|चल|मिल|कर\s*पा)|(?:no\s*(?:problem|issue|issues|worries|doubt|probs?)\b)|(?:free\s*(?:nahi|nhi|nahu|nai|नहीं))/i;

/**
 * Returns true ONLY when the customer's message contains an explicit refusal,
 * disinterest ("nahi sikhna hai", "not interested", "no thanks"), or
 * opt-out / stop-messaging request ("kyun bar bar bhej rahe ho", "mat bhejo").
 */
export function isExplicitNotInterestedMessage(rawText: string): boolean {
  const text = (rawText || '').trim();
  if (!text) return false;

  // Reject bare/casual "no", "nahi", "nehi", "nope", "no sir" without refusal context
  if (/^(?:no+|nahi+|nhi+|nehi+|nope|na+|no\s*(?:sir|ji|bro|bhai|madam|ma'?am)?|nahi\s*(?:sir|ji|bro|bhai)?|nothing|kuch\s*nahi)\s*[.!?🙏]*$/i.test(text)) {
    return false;
  }

  // Must match at least one explicit disinterest / opt-out pattern
  const matchedExplicit = EXPLICIT_NOT_INTERESTED_PATTERNS.some((rx) => rx.test(text));
  if (!matchedExplicit) return false;

  // Double-check against technical/temporary false positives unless an explicit opt-out/disinterest phrase is present
  if (FALSE_POSITIVE_NEGATIVE_GUARD.test(text)) {
    const hasHardOptOut =
      /\b(?:not\s*int(?:e)?rested|no\s+thanks?|unsubscribe|opt[\s-]?out|wrong\s*number|galat\s*number)\b|(?:mat\s*bhejo|message\s*mat\s*karo|nahi\s*sikhna|नहीं\s*सीखना|नॉट\s*इंटरेस्टेड|नो\s*थैंक्स|बार[\s-]*बार.*भेज)/i.test(
        text
      );
    if (!hasHardOptOut) return false;
  }

  return true;
}

/**
 * Check if a customer's message indicates they want to unsubscribe / opt-out,
 * and execute the complete opt-out workflow automatically.
 */
export async function checkAndExecuteOptOut(args: {
  db: SupabaseClient;
  accountId: string;
  contactId: string;
  conversationId: string;
  customerMessage: string;
  config: AiConfig;
  configOwnerUserId: string;
}): Promise<OptOutCheckResult> {
  const {
    db,
    accountId,
    contactId,
    conversationId,
    customerMessage,
    config,
    configOwnerUserId,
  } = args;

  if (!config.followupIntelligenceEnabled || !config.autoUnsubscribeEnabled) {
    return { optedOut: false };
  }

  const text = customerMessage.trim().toLowerCase();
  if (!text) return { optedOut: false };

  // 1. Check against configured keywords
  const userKeywords = config.unsubscribeKeywords || [];
  let isMatch = userKeywords.some((kw) => text.includes(kw.toLowerCase().trim()));

  // 2. Check against robust refusal patterns
  if (!isMatch) {
    isMatch = DEFAULT_OPTOUT_REGEXES.some((rx) => rx.test(text));
  }

  if (!isMatch) return { optedOut: false };

  console.log(`[ai-intelligence] Opt-out detected for contact ${contactId}: "${customerMessage}"`);

  // 3. Mark contact as opted-out in database
  await db
    .from('contacts')
    .update({
      is_opted_out: true,
      opted_out_at: new Date().toISOString(),
      opt_out_reason: customerMessage.slice(0, 255),
      lead_status: 'opted_out',
      updated_at: new Date().toISOString(),
    })
    .eq('id', contactId);

  // 4. Find or create the "Unsubscribed" tag and assign to contact
  try {
    const tagName = config.unsubscribeTagName || 'Unsubscribed';
    let tagId: string | null = null;

    const { data: existingTag } = await db
      .from('tags')
      .select('id')
      .eq('account_id', accountId)
      .ilike('name', tagName)
      .maybeSingle();

    if (existingTag) {
      tagId = existingTag.id;
    } else {
      const { data: newTag } = await db
        .from('tags')
        .insert({
          account_id: accountId,
          user_id: configOwnerUserId,
          name: tagName,
          color: '#ef4444', // red
        })
        .select('id')
        .maybeSingle();
      tagId = newTag?.id ?? null;
    }

    if (tagId) {
      // Add Unsubscribed tag (idempotent)
      await db
        .from('contact_tags')
        .insert({ contact_id: contactId, tag_id: tagId })
        .select('id')
        .maybeSingle();
    }
  } catch (err) {
    console.warn('[ai-intelligence] Failed to tag contact as unsubscribed:', err);
  }

  // 5. Disable AI auto-reply on this conversation so bot immediately stops messaging
  await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_handoff_summary: `Customer opted out / unsubscribed: "${customerMessage}"`,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId);

  // 6. Send polite opt-out confirmation message to customer
  const replyText =
    config.unsubscribeReplyText ||
    'Aapka request note kar liya gaya hai. Aage se aapko hamari taraf se koi automated WhatsApp message nahi aayega. Dhanyawad.';

  try {
    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text: replyText,
      aiGenerated: true,
    });
  } catch (err) {
    console.warn('[ai-intelligence] Failed to send opt-out confirmation text:', err);
  }

  return { optedOut: true, reason: customerMessage };
}

/**
 * Format contact profile & conversation memory into a structured prompt block
 */
export function formatContactMemoryForPrompt(args: {
  contactName?: string | null;
  contactPhone?: string | null;
  company?: string | null;
  leadStatus?: string | null;
  leadScore?: number | null;
  tags?: string[];
  notes?: string[];
  aiMemory?: string | null;
}): string {
  const {
    contactName,
    contactPhone,
    company,
    leadStatus,
    leadScore,
    tags = [],
    notes = [],
    aiMemory,
  } = args;

  const lines: string[] = ['[CUSTOMER PROFILE & CONVERSATION MEMORY]'];

  if (contactName) lines.push(`- Customer Name: ${contactName}`);
  if (contactPhone) lines.push(`- Phone: ${contactPhone}`);
  if (company) lines.push(`- Company / Organization: ${company}`);

  if (leadStatus && leadStatus !== 'new') {
    lines.push(
      `- Lead Status: ${leadStatus.toUpperCase()} (Engagement Score: ${leadScore ?? 0}/100)`
    );
  }

  if (tags.length > 0) {
    lines.push(`- Current Customer Tags: ${tags.join(', ')}`);
  }

  if (notes.length > 0) {
    lines.push(`- CRM Agent Notes: ${notes.slice(0, 3).join(' | ')}`);
  }

  if (aiMemory && aiMemory.trim()) {
    lines.push(`- Past Conversation Context & Learned Preferences: ${aiMemory.trim()}`);
  }

  lines.push(
    'Use this memory naturally when replying (e.g. greet by name, reference past queries if relevant). Never invent past details not shown above.'
  );

  return lines.join('\n');
}

/** Buying intent regex patterns */
/** Buying intent and positive interest regex patterns (Hindi, Hinglish, English) */
const AFFIRMATIVE_INTEREST_REGEX =
  /^(?:haan?|haa+|yes+|yup|sure|bilkul|zarur|bhejo|bhejiye|chahiye|chahie|interested|ok\s*send|send|ha\s*bhejo|ha\s*bhai|h)$/i;

const HIGH_INTENT_REGEX =
  /\b(kitna\s*lagega|fee|fees|price|prices|rate|rates|cost|discount|admission|join|enroll|payment|pay|qr\s*code|bank\s*details|account\s*number|upi|send\s*link|online\s*payment|ready\s*to\s*join|admission\s*lena|buy\s*karna|khareedna|lena\s*hai|chahiye|charge|charges|plan|plans|package|quotation|quote)\b/i;

const CALLBACK_REGEX =
  /\b(call\s*karo|call\s*me|baat\s*karni|phone\s*pe\s*baat|contact\s*me|number\s*par\s*call|please\s*call|phone\s*karo|call\s*kijiye)\b/i;

const QUALIFIED_REGEX =
  /\b(payment\s*done|screenshot|paid|bhej\s*diya|admission\s*done|registered|seat\s*book|booked|done\s*payment|transfer\s*done)\b/i;

const GENERAL_INTEREST_REGEX =
  /\b(syllabus|details|timing|batch|duration|address|location|certificate|course|demo|information|bhejo|bhejiye|brochure|catalogue|catalog|features)\b/i;

/** Helper to assign a tag to a contact and dispatch tag_added triggers to Automations */
async function ensureTagAssigned(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  configOwnerUserId: string,
  tagName: string,
  color: string = '#10b981',
  context?: { conversationId?: string; customerMessage?: string }
) {
  try {
    const cleanName = tagName.trim();
    let tagId: string | null = null;
    const { data: existingTag } = await db
      .from('tags')
      .select('id, name')
      .eq('account_id', accountId)
      .ilike('name', cleanName)
      .limit(1);

    if (existingTag && existingTag.length > 0) {
      tagId = existingTag[0].id;
    } else {
      const isSystem = isSystemProtectedTag(cleanName);
      const { data: newTag } = await db
        .from('tags')
        .insert({
          account_id: accountId,
          user_id: configOwnerUserId,
          name: cleanName,
          color,
        })
        .select('id')
        .limit(1);
      tagId = newTag && newTag.length > 0 ? newTag[0].id : null;
    }

    if (tagId) {
      // Dispatches tag_added trigger so automations configured for this tag execute immediately!
      await addContactTagAndDispatch({
        db,
        accountId,
        contactId,
        tagId,
        context: {
          conversation_id: context?.conversationId,
          message_text: context?.customerMessage,
        },
      });
    }
  } catch (err) {
    console.warn(`[ai-intelligence] Failed to assign tag "${tagName}":`, err);
  }
}

/** Helper to remove a tag from a contact */
async function ensureTagRemoved(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  tagName: string
) {
  try {
    const cleanName = tagName.trim();
    const { data: existingTag } = await db
      .from('tags')
      .select('id')
      .eq('account_id', accountId)
      .ilike('name', cleanName)
      .limit(1);

    if (existingTag && existingTag.length > 0) {
      await db
        .from('contact_tags')
        .delete()
        .eq('contact_id', contactId)
        .eq('tag_id', existingTag[0].id);
    }
  } catch (err) {
    console.warn(`[ai-intelligence] Failed to remove tag "${tagName}":`, err);
  }
}

/**
 * Analyzes customer message with Master Admin AI for smart lead qualification,
 * auto-assigns Interested / Not Interested tags, and guarantees exactly 1 Deal
 * per customer in the CRM Pipeline (updates existing deal instead of duplicating).
 */
function appendLine(existing: string | null | undefined, line: string): string {
  return existing?.trim() ? `${existing.trim()}\n${line}` : line;
}

export async function processFollowupIntelligence(args: {
  db: SupabaseClient;
  accountId: string;
  contactId: string;
  conversationId: string;
  customerMessage: string;
  config: AiConfig;
  configOwnerUserId: string;
}): Promise<void> {
  const { db, accountId, contactId, conversationId, customerMessage, config, configOwnerUserId } = args;

  if (!config.followupIntelligenceEnabled) return;

  const text = customerMessage.trim();
  if (!text) return;

  // 1. Fetch current contact data
  const { data: contact } = await db
    .from('contacts')
    .select('id, name, phone, lead_status, lead_score, ai_memory, is_opted_out')
    .eq('id', contactId)
    .maybeSingle();

  if (!contact || contact.is_opted_out) return;

  // 2. CSAT Survey Response Auto-Handler
  const ratingMatch =
    text.match(/^(?:⭐|rating|rate)?\s*([1-5])\s*(?:⭐|stars?|star)?$/i) ||
    text.match(/^([1-5])$/);

  if (ratingMatch) {
    const ratingValue = parseInt(ratingMatch[1], 10);
    try {
      const { data: account } = await db
        .from('accounts')
        .select('csat_enabled, google_review_url')
        .eq('id', accountId)
        .maybeSingle();

      if (account?.csat_enabled) {
        await db.from('csat_responses').insert({
          account_id: accountId,
          contact_id: contactId,
          conversation_id: conversationId,
          rating: ratingValue,
          feedback: text,
        });

        if (ratingValue >= 4 && account.google_review_url) {
          const reviewMsg =
            `Thank you so much for the ${'⭐'.repeat(ratingValue)} rating! 🥰 It truly means the world to our team.\n\n` +
            `Could you please take 30 seconds to support us by leaving a review on Google?\n` +
            `👉 ${account.google_review_url}\n\n` +
            `We really appreciate your time and support! 🙏`;

          await db.from('messages').insert({
            conversation_id: conversationId,
            sender_type: 'bot',
            content: reviewMsg,
            status: 'sent',
          });
        } else if (ratingValue <= 3) {
          const apologyMsg =
            `Thank you for your honest feedback. 🙏 We're truly sorry that your experience wasn't 5-star quality today.\n\n` +
            `Our support lead has been notified and will reach out to ensure your concerns are resolved.`;

          await db.from('messages').insert({
            conversation_id: conversationId,
            sender_type: 'bot',
            content: apologyMsg,
            status: 'sent',
          });
        }
      }
    } catch (csatErr) {
      console.warn('[ai-intelligence] CSAT handler notice:', csatErr);
    }
  }

  // 3. Automated Lead Qualification & Tagging Toggle Check
  const dealsEnabled = config.leadQualificationEnabled !== false;
  const tagsEnabled = config.autoTaggingEnabled !== false;

  if (!dealsEnabled && !tagsEnabled) {
    // Both automated pipeline deals and auto-tagging are disabled by user.
    return;
  }

  // 4. Zero-Duplication Check: Query all existing deals for this customer (by contact_id or phone)
  let existingDeal: any = null;
  if (dealsEnabled) {
    const existingDeals = await findExistingDealsForCustomer(db, {
      accountId,
      contactId,
    });

    // Self-heal: If multiple deals exist for this contact, delete older duplicates
    if (existingDeals && existingDeals.length > 1) {
      const dupeIds = existingDeals.slice(1).map((d: any) => d.id);
      await db.from('deals').delete().in('id', dupeIds);
    }
    existingDeal = existingDeals && existingDeals.length > 0 ? existingDeals[0] : null;
  }

  // 5. Smart Intent Analysis using Master Admin AI (OpenAI / Gemini from platform_settings)
  const { data: recentMsgs } = await db
    .from('messages')
    .select('sender_type, content_text')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(5);

  const { data: accountTags } = await db
    .from('tags')
    .select('name')
    .eq('account_id', accountId);

  const tagList = accountTags?.map((t: any) => t.name).join(', ') || 'Interested, Not Interested, High Intent, New Lead';

  let isInterested = false;
  let sentiment: 'interested' | 'not_interested' | 'neutral' = 'neutral';
  let tagToApply: string | null = null;
  let tagToRemove: string | null = null;
  let summary = `Inquiry: "${text.slice(0, 100)}"`;
  // When the customer asked to be contacted ("kal 5 baje", "Monday ko").
  let followupAt: Date | null = null;
  let followupReason: string | null = null;
  const analysisNow = new Date();

  try {
    const historySnippet = (recentMsgs || [])
      .reverse()
      .map((m: any) => `${m.sender_type === 'customer' ? 'Customer' : 'Bot'}: ${m.content_text || ''}`)
      .join('\n');

    const prompt = `You are an expert CRM Lead Qualification and Sentiment Analysis AI for an Indian WhatsApp Business.
Analyze this incoming customer message in the context of recent chat history and determine if the customer is Interested or Not Interested.

CONVERSATION CONTEXT (last few messages):
${historySnippet || 'None'}

CURRENT INCOMING CUSTOMER MESSAGE: "${text}"
AVAILABLE TAGS IN CRM: [${tagList}]
CURRENT DATE & TIME (India, IST): ${formatFollowupMoment(analysisNow)} — ${new Date(analysisNow.getTime() + 330 * 60_000).toISOString().slice(0, 16)}+05:30

ANALYSIS RULES:
1. "Interested":
   - Asking about prices, rates, fees, cost, discounts, quotations, plans (e.g. "kya price hai", "rate batao", "kitna lagega", "fees", "cost?").
   - Asking for demo, details, catalog, course, service, features, brochure (e.g. "demo do", "details bhejo", "bhejo bhai", "bro details", "information do").
   - Short affirmative confirmation to a previous bot message/pitch (e.g. Bot asked "kya aapko demo chahiye?" or sent offer, and customer says "haan", "ha", "yes", "y", "sure", "bhejo", "chahiye", "okay send").
   - Requesting a phone call or callback (e.g. "call karo", "call me", "phone pe baat karni hai", "number do").
   - Wanting to buy, enroll, join, or register (e.g. "lena hai", "buy karna hai", "join karna hai", "admission lena hai", "interested").
   -> Set: is_interested = true, sentiment = "interested", tag_to_apply = "Interested", tag_to_remove = "Not Interested".

2. "Not Interested" (BE VERY STRICT — avoid false positives!):
   - ONLY apply "Not Interested" when the customer EXPLICITLY and UNAMBIGUOUSLY rejects the course/product/offer or asks to stop receiving messages:
     * Explicit disinterest/refusal: "not interested", "no thanks", "nahi sikhna hai", "नहीं सीखना है", "nahi chahiye", "nahi lena hai", "course nahi karna", "join nahi karna", "mujhe nahi chahiye".
     * Explicit annoyance / opt-out: "kyun bar bar message bhej rahe ho", "क्यों बार-बार भेज रहा है", "mat bhejo", "message mat karo", "stop messaging", "don't message me", "unsubscribe", "number hatao", "wrong number", "galat number", "ai band karo".
   - DO NOT mark as "Not Interested" (use "neutral" with tag_to_apply = null instead!) when:
     * Customer just writes a short/casual "no", "nahi", "nehi", "no sir", "no problem", "no issue", "nothing" in the middle of a normal conversation.
     * Customer reports a technical, login, link, portal, video, or payment issue (e.g. "login nhi ho raha", "run don't", "join nahi ho raha", "server sahi nhi hai").
     * Customer asks a pricing/free/discount question containing negation (e.g. "free nahi hai?", "akdam free nahu hai").
     * Customer is temporarily busy or unable to attend today (e.g. "aaj class nhi kar pa raha", "abhi busy hoon", "thoda disturb hoon", "baad me karunga").
     * Customer shares a phone number ("my no is...").
   -> Only when genuinely and explicitly uninterested/refusing: Set is_interested = false, sentiment = "not_interested", tag_to_apply = "Not Interested", tag_to_remove = "Interested".

3. "Neutral":
   - Casual greeting ("hi", "hello", "good morning"), short "no"/"nahi"/"ok"/"hmm" in normal chat, support/login/technical issues, temporary unavailability, or unclear messages.
   -> Set: is_interested = false, sentiment = "neutral", tag_to_apply = null, tag_to_remove = null.

4. "Follow-up time":
   - If the customer says WHEN to contact them or when they will decide/pay/visit/reply (e.g. "kal shaam 5 baje call karna", "Monday ko batata hoon", "10 tarikh ko payment karunga", "2 din baad message karo", "next week", "tomorrow 11 am"), resolve it against CURRENT DATE & TIME and set followup_at to that moment as ISO 8601 with +05:30.
   - Only a day given -> 10:00 that day. Only a time given -> its next occurrence. "next week" -> next Monday 10:00.
   - "kal" about the PAST ("kal order kiya tha") is yesterday -> NOT a follow-up time.
   - No time/date mentioned, or the customer refused -> followup_at = null.
   - followup_reason: short note of what was promised (e.g. "Customer will confirm payment"), else null.

Return ONLY raw valid JSON:
{
  "is_interested": boolean,
  "sentiment": "interested" | "not_interested" | "neutral",
  "tag_to_apply": "Interested" | "Not Interested" | null,
  "tag_to_remove": "Interested" | "Not Interested" | null,
  "summary": "1 sentence explanation in Hinglish/English",
  "followup_at": "2026-01-31T17:00:00+05:30" | null,
  "followup_reason": string | null
}`;

    const rawAi = await generateWithAdminAi(prompt, {
      systemPrompt: 'You are an expert CRM Lead Qualification and Sentiment Analysis AI. Return only valid JSON.',
      overrideApiKey: config?.apiKey || undefined,
      overrideModel: config?.model || undefined,
    });

    const cleanJson = rawAi.replace(/```json/gi, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(cleanJson);
    if (typeof parsed.is_interested === 'boolean') isInterested = parsed.is_interested;
    if (parsed.sentiment) sentiment = parsed.sentiment;
    if (parsed.tag_to_apply) tagToApply = parsed.tag_to_apply;
    if (parsed.tag_to_remove) tagToRemove = parsed.tag_to_remove;
    if (parsed.summary) summary = parsed.summary;
    followupAt = acceptFollowupAt(parsed.followup_at, analysisNow);
    if (followupAt && typeof parsed.followup_reason === 'string' && parsed.followup_reason.trim()) {
      followupReason = parsed.followup_reason.trim().slice(0, 200);
    }
  } catch (aiErr) {
    console.warn('[ai-intelligence] Admin AI qualification notice, using rule fallback:', aiErr);
    followupAt = parseFollowupFromText(text, analysisNow);
    const lastMsgFromBot = recentMsgs && recentMsgs.length > 0 && recentMsgs[0].sender_type === 'bot';

    if (AFFIRMATIVE_INTEREST_REGEX.test(text) && lastMsgFromBot) {
      isInterested = true;
      sentiment = 'interested';
      tagToApply = 'Interested';
      tagToRemove = 'Not Interested';
      summary = `Customer confirmed interest: "${text}"`;
    } else if (
      QUALIFIED_REGEX.test(text) ||
      HIGH_INTENT_REGEX.test(text) ||
      GENERAL_INTEREST_REGEX.test(text) ||
      CALLBACK_REGEX.test(text)
    ) {
      isInterested = true;
      sentiment = 'interested';
      tagToApply = 'Interested';
      tagToRemove = 'Not Interested';
      summary = `Customer interested: "${text.slice(0, 80)}"`;
    } else if (isExplicitNotInterestedMessage(text)) {
      isInterested = false;
      sentiment = 'not_interested';
      tagToApply = 'Not Interested';
      tagToRemove = 'Interested';
      summary = `Customer indicated not interested: "${text.slice(0, 80)}"`;
    }
  }

  // Strict guardrail against false-positive "Not Interested" auto-tagging
  // (e.g., casual "no" / "nahi" mid-chat, login/portal errors, pricing questions, temporary unavailability).
  const aiProposedNotInterested =
    sentiment === 'not_interested' ||
    (tagToApply !== null && tagToApply.toLowerCase().includes('not interested'));

  if (aiProposedNotInterested && !isExplicitNotInterestedMessage(text)) {
    console.log(
      `[ai-intelligence] Suppressed ambiguous "Not Interested" tag for contact ${contactId}: "${text.slice(0, 100)}"`
    );
    sentiment = 'neutral';
    tagToApply = null;
    tagToRemove = null;
  }

  // Enforce strict mutual exclusivity between "Interested" and "Not Interested"
  if (tagToApply && tagToApply.toLowerCase() === 'interested') {
    tagToRemove = 'Not Interested';
  } else if (tagToApply && tagToApply.toLowerCase().includes('not interested')) {
    tagToRemove = 'Interested';
  }

  // 6. Execute Automatic Tagging (Controlled by tagsEnabled toggle)
  if (tagsEnabled) {
    if (tagToRemove) {
      await ensureTagRemoved(db, accountId, contactId, tagToRemove);
    }
    if (tagToApply) {
      const tagColor = tagToApply.toLowerCase().includes('not') ? '#ef4444' : '#10b981';
      await ensureTagAssigned(
        db,
        accountId,
        contactId,
        configOwnerUserId,
        tagToApply,
        tagColor,
        { conversationId, customerMessage: text }
      );
    }
  }

  // A refusal cancels any time the customer mentioned.
  if (sentiment === 'not_interested') followupAt = null;

  // 7. Deal Management (Controlled by dealsEnabled toggle, Guaranteed Single Deal per Customer)
  if (dealsEnabled) {
    const todayStr = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

    // The customer named a moment → follow up exactly then (058).
    const followupNote = followupAt
      ? `[AI Follow-up ${formatFollowupMoment(followupAt)}]: ${followupReason || `Customer said: "${text.slice(0, 120)}"`}`
      : null;
    const followupPatch = followupAt
      ? {
          ai_followup_at: followupAt.toISOString(),
          expected_close_date: followupDateString(followupAt),
          ai_followup_enabled: true,
        }
      : null;

    if (existingDeal) {
      // 1-Customer 1-Deal Guarantee: Update existing deal, never create a duplicate!
      if (isInterested) {
        const updatedNotes = existingDeal.notes
          ? `${existingDeal.notes}\n[AI Update ${todayStr}]: ${summary}`
          : `[AI Lead]: ${summary}`;
        await db
          .from('deals')
          .update({
            notes: followupNote ? `${updatedNotes}\n${followupNote}` : updatedNotes,
            conversation_id: conversationId,
            ...followupPatch,
            ...(followupNote
              ? { followup_instructions: appendLine(existingDeal.followup_instructions, followupNote) }
              : {}),
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingDeal.id);
      } else if (followupPatch && followupNote) {
        await db
          .from('deals')
          .update({
            notes: appendLine(existingDeal.notes, followupNote),
            conversation_id: conversationId,
            ...followupPatch,
            followup_instructions: appendLine(existingDeal.followup_instructions, followupNote),
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingDeal.id);
      } else if (sentiment === 'not_interested') {
        const updatedNotes = existingDeal.notes
          ? `${existingDeal.notes}\n[AI Note ${todayStr}]: Customer indicated not interested (${summary})`
          : `Customer indicated not interested (${summary})`;
        await db
          .from('deals')
          .update({
            notes: updatedNotes,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingDeal.id);
      }
    } else {
      // No existing deal exists. ONLY create a deal if customer is genuinely interested
      // (or asked to be contacted at a set time).
      if (isInterested || followupAt) {
        const pipeResult = await ensureDefaultPipelineForAccount(db, accountId, configOwnerUserId);

        if (pipeResult) {
          const followUpDate = new Date();
          followUpDate.setDate(followUpDate.getDate() + 2);

          const dealTitle = `Deal: ${(contact as any)?.name || (contact as any)?.phone || 'Inbound Lead'}`;

          await findAndMergeOrCreateDeal(db, {
            user_id: configOwnerUserId,
            account_id: accountId,
            pipeline_id: pipeResult.pipelineId,
            stage_id: pipeResult.stageId,
            contact_id: contactId,
            conversation_id: conversationId,
            title: dealTitle,
            value: 0,
            currency: 'INR',
            status: 'open',
            expected_close_date: followupPatch?.expected_close_date ?? followUpDate.toISOString().split('T')[0],
            notes: followupNote ? `[AI Qualified Lead]: ${summary}\n${followupNote}` : `[AI Qualified Lead]: ${summary}`,
            ai_followup_enabled: true,
            ai_followup_at: followupPatch?.ai_followup_at ?? null,
            followup_instructions: followupNote,
          });
        }
      }
      // If isInterested is false (casual greeting, spam, etc.), DO NOT insert any deal!
    }
  }

  // 8. Update Contact AI Memory, Status, and Score
  let currentStatus = contact.lead_status || 'new';
  let currentScore = contact.lead_score || 0;
  if (isInterested) {
    currentStatus = 'hot';
    currentScore = Math.max(currentScore, 85);
  } else if (sentiment === 'not_interested') {
    currentStatus = 'lost';
    currentScore = Math.min(currentScore, 10);
  }

  let updatedMemory = contact.ai_memory || '';
  if (text.length > 5 && !updatedMemory.toLowerCase().includes(text.toLowerCase().slice(0, 30))) {
    const memorySnippet = `Customer inquiry: "${summary}"`;
    updatedMemory = updatedMemory ? `${updatedMemory} | ${memorySnippet}`.slice(-400) : memorySnippet;
  }

  await db
    .from('contacts')
    .update({
      lead_status: currentStatus,
      lead_score: currentScore,
      ai_memory: updatedMemory,
      updated_at: new Date().toISOString(),
    })
    .eq('id', contactId);
}
