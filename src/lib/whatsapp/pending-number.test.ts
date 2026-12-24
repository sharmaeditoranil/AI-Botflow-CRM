import { beforeAll, describe, expect, it, vi } from 'vitest'

let sealPendingNumber: typeof import('./pending-number').sealPendingNumber
let openPendingNumber: typeof import('./pending-number').openPendingNumber

const P = { accountId: 'acc', accessToken: 'secret-token', wabaIds: ['W1', 'W2'], coexistence: true }

beforeAll(async () => {
  vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32))
  vi.resetModules()
  ;({ sealPendingNumber, openPendingNumber } = await import('./pending-number'))
})

describe('pending number', () => {
  it('round-trips for the same account and hides the token', () => {
    const sealed = sealPendingNumber(P)
    expect(sealed).not.toContain('secret-token')
    expect(openPendingNumber(sealed, 'acc')).toEqual(P)
  })
  it('is refused for another account, after 15 minutes, or when changed', () => {
    const sealed = sealPendingNumber(P, 1_000)
    expect(openPendingNumber(sealed, 'other', 2_000)).toBeNull()
    expect(openPendingNumber(sealed, 'acc', 1_000 + 15 * 60_000)).toBeNull()
    expect(openPendingNumber(sealed.slice(0, -1) + (sealed.endsWith('0') ? '1' : '0'), 'acc', 2_000)).toBeNull()
    expect(openPendingNumber(undefined, 'acc')).toBeNull()
  })
  it('fits in a cookie', () => {
    expect(sealPendingNumber({ ...P, accessToken: 'x'.repeat(400) }).length).toBeLessThan(3500)
  })
})
