import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deleteNumberHistory } from './delete-number-history'

/** Records every call as [table, op, filters]; conversations hold `ids`. */
function fakeDb(ids: string[], failDelete = false) {
  const log: { table: string; op: string; filters: Record<string, unknown> }[] = []
  const db = {
    from(table: string) {
      const entry = { table, op: 'select', filters: {} as Record<string, unknown> }
      log.push(entry)
      let range = [0, 999]
      const q = {
        select: () => q,
        update: () => ((entry.op = 'update'), q),
        delete: () => ((entry.op = 'delete'), q),
        eq: (c: string, v: unknown) => ((entry.filters[c] = v), q),
        in: (c: string, v: unknown) => ((entry.filters[c] = v), q),
        order: () => q,
        range: (a: number, b: number) => ((range = [a, b]), q),
        then: (resolve: (v: unknown) => unknown) =>
          resolve(
            entry.op === 'select'
              ? { data: ids.slice(range[0], range[1] + 1).map((id) => ({ id })), error: null }
              : { data: null, error: failDelete && entry.op === 'delete' ? { message: 'boom' } : null },
          ),
      }
      return q
    },
  }
  return { db: db as unknown as SupabaseClient, log }
}

describe('deleteNumberHistory', () => {
  it('deletes only this account and number, unlinking deals first', async () => {
    const { db, log } = fakeDb(['c1', 'c2'])
    expect(await deleteNumberHistory(db, 'acc', 'num')).toBe(2)
    expect(log[0].filters).toEqual({ account_id: 'acc', whatsapp_config_id: 'num' })
    expect(log.slice(1).map((l) => `${l.table}:${l.op}`)).toEqual(['deals:update', 'conversations:delete'])
    for (const l of log) expect(l.filters.account_id).toBe('acc')
    expect(log[2].filters.id).toEqual(['c1', 'c2'])
  })

  it('handles more chats than one request returns', async () => {
    const { db, log } = fakeDb(Array.from({ length: 1250 }, (_, i) => `c${i}`))
    expect(await deleteNumberHistory(db, 'acc', 'num')).toBe(1250)
    const deleted = log.filter((l) => l.op === 'delete').flatMap((l) => l.filters.id as string[])
    expect(new Set(deleted).size).toBe(1250)
  })

  it('deletes nothing when the number has no chats, and surfaces errors', async () => {
    const empty = fakeDb([])
    expect(await deleteNumberHistory(empty.db, 'acc', 'num')).toBe(0)
    expect(empty.log.some((l) => l.op === 'delete')).toBe(false)
    await expect(deleteNumberHistory(fakeDb(['c1'], true).db, 'acc', 'num')).rejects.toThrow('boom')
  })
})
