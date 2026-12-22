/** Plan limits at or above this are "unlimited" (plans store 999999). */
export const UNLIMITED_AT = 999_999;

export function isUnlimited(limit: number | null | undefined): boolean {
  return typeof limit === 'number' && limit >= UNLIMITED_AT;
}

/** "Unlimited", or the limit in Indian grouping (1,00,000). */
export function formatLimit(limit: number | null | undefined): string {
  if (isUnlimited(limit)) return 'Unlimited';
  return (limit ?? 0).toLocaleString('en-IN');
}

/**
 * Team seats and automations are small counts; plans store 999 there to mean
 * "no limit" (999999 is used for contacts/broadcasts). Map it to UNLIMITED_AT
 * so the UI shows "Unlimited" instead of "1 / 999".
 */
export function smallCountLimit(limit: number): number {
  return limit >= 999 ? UNLIMITED_AT : limit;
}
