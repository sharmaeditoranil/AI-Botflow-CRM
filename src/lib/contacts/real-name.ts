/**
 * Is this text a customer's actual name, or only a stand-in?
 *
 * Contacts created without a known name carry a placeholder ("Customer",
 * "Webhook Lead") or just their phone number in `contacts.name`. None of
 * those may be used as the name in a message, and none may overwrite a
 * real name we already have.
 */
const PLACEHOLDER_NAMES = new Set([
  'customer',
  'webhook lead',
  'test ping',
  'unknown',
  'null',
  'undefined',
  'n/a',
  'na',
]);

/** Last-resort word when nobody knows the customer's name. */
export const NO_NAME_FALLBACK = 'Customer';

/** The trimmed name, or '' when the value is not a real name. */
export function realName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  if (!name || PLACEHOLDER_NAMES.has(name.toLowerCase())) return '';
  // No letter in any script: a phone number, "-", "." and the like.
  if (!/\p{L}/u.test(name)) return '';
  return name;
}

/** The first real name among the candidates, or ''. */
export function pickRealName(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const name = realName(candidate);
    if (name) return name;
  }
  return '';
}
