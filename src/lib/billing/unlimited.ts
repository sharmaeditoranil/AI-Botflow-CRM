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
