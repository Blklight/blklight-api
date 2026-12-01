// Shared with blklight.github.io/src/features/invoices/calc.ts: keep both copies identical (same tests in tests/invoices).
/**
 * Pure totals for quotes and invoices. Money is integer cents end to end; the
 * API runs the same algorithm to freeze `totalCentsSnapshot` on send, so any
 * change here must be mirrored there (same cases in both calc tests).
 */

export const COMPLEXITY = ["low", "medium", "high"] as const;
export type Complexity = (typeof COMPLEXITY)[number];

export const COMPLEXITY_MULTIPLIER: Record<Complexity, number> = {
  low: 1,
  medium: 1.2,
  high: 1.5,
};

/** `hourly`: hours × multiplier × rate. `fixed`: quantity × unit price, no hours. */
export type InvoiceItemInput =
  | {
      type: "hourly";
      hours: number;
      complexity: Complexity;
      unitPriceCents: number;
    }
  | { type: "fixed"; quantity: number; unitPriceCents: number };

export interface ItemTotals {
  adjustedHours: number;
  costCents: number;
}

export const DISCOUNT_TYPES = ["percent", "fixed"] as const;
export type DiscountType = (typeof DISCOUNT_TYPES)[number];
/** "add": tax charged on top (client pays more). "withhold": retained at source (client pays less). */
export const TAX_MODES = ["add", "withhold"] as const;
export type TaxMode = (typeof TAX_MODES)[number];

export interface Adjustments {
  contingencyPct?: number;
  discountType?: DiscountType;
  /** Percent (0–100) when "percent", cents when "fixed". */
  discountValue?: number;
  taxPct?: number;
  taxMode?: TaxMode;
  hoursPerDay?: number;
}

export interface InvoiceTotals {
  totalHours: number;
  workDays: number;
  baseCents: number;
  discountCents: number;
  contingencyCents: number;
  taxCents: number;
  totalCents: number;
}

// Strips float noise (8 × 1.2 = 9.600000000000001) before rounding up days.
const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export function itemTotals(item: InvoiceItemInput): ItemTotals {
  if (item.type === "fixed") {
    return {
      adjustedHours: 0,
      costCents: Math.round(item.quantity * item.unitPriceCents),
    };
  }
  const adjustedHours = item.hours * COMPLEXITY_MULTIPLIER[item.complexity];
  return {
    adjustedHours,
    costCents: Math.round(adjustedHours * item.unitPriceCents),
  };
}

/**
 * Order: items → minus discount → plus contingency (on the discounted value)
 * → plus or minus tax (on that) → total. A fixed discount never exceeds the base.
 */
export function invoiceTotals(
  items: InvoiceItemInput[],
  adj: Adjustments = {},
): InvoiceTotals {
  const {
    contingencyPct = 0,
    discountType = "percent",
    discountValue = 0,
    taxPct = 0,
    taxMode = "add",
    hoursPerDay = 8,
  } = adj;
  let hours = 0;
  let baseCents = 0;
  for (const item of items) {
    const t = itemTotals(item);
    hours += t.adjustedHours;
    baseCents += t.costCents;
  }
  const discountCents = Math.min(
    baseCents,
    discountType === "percent"
      ? Math.round(baseCents * (discountValue / 100))
      : Math.round(discountValue),
  );
  const discounted = baseCents - discountCents;
  const contingencyCents = Math.round(discounted * (contingencyPct / 100));
  const taxable = discounted + contingencyCents;
  const taxCents = Math.round(taxable * (taxPct / 100));
  return {
    totalHours: round(hours, 1),
    workDays: Math.ceil(round(hours, 6) / hoursPerDay),
    baseCents,
    discountCents,
    contingencyCents,
    taxCents,
    totalCents: taxMode === "add" ? taxable + taxCents : taxable - taxCents,
  };
}
