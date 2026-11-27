import { describe, expect, it } from 'vitest';
import { formatLimit, isUnlimited } from './unlimited';
import { startOfMonthIst } from './limits';

describe('unlimited plan limits', () => {
  it('treats 999999+ as unlimited', () => {
    expect(isUnlimited(999999)).toBe(true);
    expect(formatLimit(999999)).toBe('Unlimited');
    expect(isUnlimited(5000)).toBe(false);
    expect(formatLimit(100000)).toBe('1,00,000');
  });
});

describe('startOfMonthIst', () => {
  it('is 00:00 IST on the 1st', () => {
    expect(startOfMonthIst(new Date('2026-11-27T09:00:00Z')).toISOString()).toBe('2026-10-31T18:30:00.000Z');
    // 1 Dec 02:00 IST is still 30 Nov in UTC — but December in India.
    expect(startOfMonthIst(new Date('2026-11-30T20:30:00Z')).toISOString()).toBe('2026-11-30T18:30:00.000Z');
  });
});
