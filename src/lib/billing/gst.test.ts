import { describe, expect, it } from 'vitest';
import { calculateGst, formatInr, invoiceFigures } from './gst';

describe('calculateGst', () => {
  it('keeps paise', () => {
    expect(calculateGst(7)).toMatchObject({ gst: 1.26, total: 8.26 });
    expect(calculateGst(14)).toMatchObject({ gst: 2.52, total: 16.52 });
    expect(calculateGst(10)).toMatchObject({ gst: 1.8, total: 11.8 });
    expect(calculateGst(999)).toMatchObject({ gst: 179.82, total: 1178.82 });
  });

  it('splits CGST/SGST so they add back to GST', () => {
    for (const base of [7, 14, 3, 1, 999, 2499, 123.45]) {
      const g = calculateGst(base);
      expect(Math.round((g.cgst + g.sgst) * 100)).toBe(Math.round(g.gst * 100));
    }
    expect(calculateGst(3)).toMatchObject({ gst: 0.54, cgst: 0.27, sgst: 0.27 });
    expect(calculateGst(1)).toMatchObject({ gst: 0.18, cgst: 0.09, sgst: 0.09 });
  });
});

describe('formatInr', () => {
  it('always shows two decimals', () => {
    expect(formatInr(1.26)).toBe('₹1.26');
    expect(formatInr(1178.8)).toBe('₹1,178.80');
  });
});

describe('invoiceFigures', () => {
  it('keeps a correct stored split', () => {
    expect(invoiceFigures(8.26, 7, 1.26)).toMatchObject({ taxable: 7, gst: 1.26, total: 8.26 });
  });
  it('re-derives a whole-rupee-rounded GST from the amount paid', () => {
    const f = invoiceFigures(8, 7, 1);
    expect(f).toMatchObject({ taxable: 6.78, gst: 1.22, total: 8 });
    expect(Math.round((f.cgst + f.sgst) * 100)).toBe(122);
  });
  it('derives from the total when nothing was stored', () => {
    expect(invoiceFigures(1178.82)).toMatchObject({ taxable: 999, gst: 179.82 });
  });
});
