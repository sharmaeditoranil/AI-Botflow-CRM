import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows, IN_CHUNK } from '@/lib/supabase/fetch-all'

/**
 * Permanently delete every chat that lives on one WhatsApp number
 * (messages, reactions and notifications cascade). Contacts, deals,
 * payments and notes are kept; deals only lose their link to the chat,
 * because `deals.conversation_id` has no ON DELETE rule and would block
 * the delete.
 *
 * Returns how many conversations were removed. Throws on the first
 * database error, so a caller never reports success on a partial delete;
 * running it again finishes the rest.
 */
export async function deleteNumberHistory(
  db: SupabaseClient,
  accountId: string,
  whatsappConfigId: string,
): Promise<number> {
  const rows = await fetchAllRows<{ id: string }>((from, to) =>
    db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('whatsapp_config_id', whatsappConfigId)
      .order('id')
      .range(from, to),
  )

  for (let i = 0; i < rows.length; i += IN_CHUNK) {
    const ids = rows.slice(i, i + IN_CHUNK).map((r) => r.id)
    const { error: dealError } = await db
      .from('deals')
      .update({ conversation_id: null })
      .eq('account_id', accountId)
      .in('conversation_id', ids)
    if (dealError) throw new Error(dealError.message)

    const { error } = await db
      .from('conversations')
      .delete()
      .eq('account_id', accountId)
      .in('id', ids)
    if (error) throw new Error(error.message)
  }
  return rows.length
}
