import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSeatStatus } from './seats';

function fakeDb(maxTeamMembers: number | null, members: number): SupabaseClient {
  const chain = (result: unknown) => {
    const c: Record<string, unknown> = {};
    c.select = () => c;
    c.eq = () => c;
    c.maybeSingle = () => Promise.resolve(result);
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
    return c;
  };
  return {
    from: (table: string) =>
      table === 'accounts'
        ? chain({ data: maxTeamMembers == null ? null : { plans: { max_team_members: maxTeamMembers } } })
        : chain({ count: members }),
  } as unknown as SupabaseClient;
}

describe('getSeatStatus', () => {
  it('is full when every seat is used', async () => {
    expect(await getSeatStatus(fakeDb(3, 3), 'a')).toMatchObject({ used: 3, max: 3, full: true });
  });
  it('has room below the limit', async () => {
    expect(await getSeatStatus(fakeDb(3, 2), 'a')).toMatchObject({ full: false });
  });
  it('treats 999 seats as unlimited', async () => {
    expect(await getSeatStatus(fakeDb(999, 5000), 'a')).toMatchObject({ unlimited: true, full: false });
  });
  it('falls back to 2 seats without a plan', async () => {
    expect(await getSeatStatus(fakeDb(null, 2), 'a')).toMatchObject({ max: 2, full: true });
  });
});
