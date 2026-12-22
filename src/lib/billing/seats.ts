import type { SupabaseClient } from '@supabase/supabase-js';
import { isUnlimited, smallCountLimit } from './unlimited';

/** Default seat count when an account has no plan row (matches the trial fallback in limits.ts). */
const FALLBACK_SEATS = 2;

export interface SeatStatus {
  used: number;
  max: number;
  unlimited: boolean;
  full: boolean;
}

/**
 * Team seats used vs. the account's plan limit. `db` must be a service-role
 * client: it counts every profile in the account regardless of RLS.
 */
export async function getSeatStatus(db: SupabaseClient, accountId: string): Promise<SeatStatus> {
  const [{ data: account }, { count }] = await Promise.all([
    db.from('accounts').select('plans(max_team_members)').eq('id', accountId).maybeSingle(),
    db.from('profiles').select('id', { count: 'exact', head: true }).eq('account_id', accountId),
  ]);
  const plans = (account as { plans?: unknown } | null)?.plans;
  const plan = (Array.isArray(plans) ? plans[0] : plans) as { max_team_members?: number | null } | undefined;
  const max = smallCountLimit(Number(plan?.max_team_members) || FALLBACK_SEATS);
  const used = count ?? 1;
  const unlimited = isUnlimited(max);
  return { used, max, unlimited, full: !unlimited && used >= max };
}

export function seatLimitMessage(s: SeatStatus): string {
  return `Your plan allows ${s.max} team member${s.max === 1 ? '' : 's'} and all ${s.used} seats are in use. Upgrade your plan or remove a member to add someone new.`;
}
