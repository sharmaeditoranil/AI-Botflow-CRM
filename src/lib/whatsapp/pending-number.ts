import { decrypt, encrypt } from './encryption'

// ------------------------------------------------------------
// "Which number?" step of Meta Embedded Signup.
//
// Meta's redirect returns only a code, never the number picked on its
// page. When the shared account has several numbers, the signup is parked
// in a short-lived, encrypted, httpOnly cookie and the user picks the
// number in the CRM (/api/whatsapp/embedded-signup/number).
// ------------------------------------------------------------

export const PENDING_NUMBER_COOKIE = 'wa_pending_number'
const MAX_AGE_S = 15 * 60

export const pendingNumberCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api/whatsapp/embedded-signup',
  maxAge: MAX_AGE_S,
}

export interface PendingNumber {
  accountId: string
  accessToken: string
  wabaIds: string[]
  coexistence: boolean
}

export function sealPendingNumber(p: PendingNumber, now = Date.now()): string {
  return encrypt(JSON.stringify({ ...p, exp: now + MAX_AGE_S * 1000 }))
}

/** The parked signup, or null if missing, tampered with, expired or another account's. */
export function openPendingNumber(
  sealed: string | undefined,
  accountId: string,
  now = Date.now(),
): PendingNumber | null {
  if (!sealed) return null
  try {
    const p = JSON.parse(decrypt(sealed)) as PendingNumber & { exp: number }
    if (p.accountId !== accountId || !(p.exp > now)) return null
    return { accountId: p.accountId, accessToken: p.accessToken, wabaIds: p.wabaIds, coexistence: p.coexistence }
  } catch {
    return null
  }
}
