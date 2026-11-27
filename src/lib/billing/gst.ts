// GST to the paisa. Invoices must show the exact tax: 18% of ₹7 is
// ₹1.26, not ₹1 — rounding GST to whole rupees misstated the tax on
// every invoice whose base wasn't a multiple that happened to round clean.

export const GST_RATE = 18;

/** Round to 2 decimals (paise), immune to 1.005-style float drift. */
export function roundPaise(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export interface GstBreakdown {
  taxable: number;
  rate: number;
  gst: number;
  /** Intra-state split; CGST + SGST always equals `gst`. */
  cgst: number;
  sgst: number;
  total: number;
}

export function calculateGst(taxable: number, rate: number = GST_RATE): GstBreakdown {
  const base = roundPaise(taxable);
  const gst = roundPaise((base * rate) / 100);
  const cgst = roundPaise(gst / 2);
  return { taxable: base, rate, gst, cgst, sgst: roundPaise(gst - cgst), total: roundPaise(base + gst) };
}

/** ₹1,234.50 — always two decimals for invoices. */
export function formatInr(amount: number): string {
  return `₹${roundPaise(amount).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Figures for an invoice from what was stored. Older invoices stored GST
 * rounded to whole rupees (₹7 → ₹1.00); when the stored GST isn't 18% of
 * the stored taxable value, the split is re-derived from the amount
 * actually paid, so the invoice always adds up to the real payment.
 */
export function invoiceFigures(
  totalPaid: number,
  storedTaxable?: number | null,
  storedGst?: number | null,
  rate: number = GST_RATE,
): GstBreakdown {
  const total = roundPaise(totalPaid);
  const taxable = storedTaxable == null ? NaN : Number(storedTaxable);
  const gst = storedGst == null ? NaN : Number(storedGst);
  const consistent =
    Number.isFinite(taxable) &&
    Number.isFinite(gst) &&
    Math.abs(roundPaise((taxable * rate) / 100) - gst) < 0.011 &&
    Math.abs(roundPaise(taxable + gst) - total) < 0.011;
  const base = consistent ? roundPaise(taxable) : roundPaise(total / (1 + rate / 100));
  const tax = roundPaise(total - base);
  const cgst = roundPaise(tax / 2);
  return { taxable: base, rate, gst: tax, cgst, sgst: roundPaise(tax - cgst), total };
}
