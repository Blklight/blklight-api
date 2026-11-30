import { describe, expect, it } from "vitest";
import {
  type InvoiceItemInput,
  invoiceTotals,
  itemTotals,
} from "../../src/features/invoices/invoices.calc";

const hourly = (
  hours: number,
  complexity: "low" | "medium" | "high" = "low",
  unitPriceCents = 5000,
): InvoiceItemInput => ({ type: "hourly", hours, complexity, unitPriceCents });

describe("invoiceTotals", () => {
  it("returns zeros for an empty list", () => {
    expect(invoiceTotals([], { contingencyPct: 20 })).toEqual({
      totalHours: 0,
      workDays: 0,
      baseCents: 0,
      discountCents: 0,
      contingencyCents: 0,
      taxCents: 0,
      totalCents: 0,
    });
  });

  it.each([
    ["low", 8, 40000],
    ["medium", 9.6, 48000],
    ["high", 12, 60000],
  ] as const)("applies the %s multiplier", (complexity, hours, cents) => {
    expect(itemTotals(hourly(8, complexity))).toEqual({
      adjustedHours: hours,
      costCents: cents,
    });
  });

  it("adds contingency on top of the base", () => {
    const items = [hourly(8, "medium")];
    expect(invoiceTotals(items).totalCents).toBe(48000);
    const t = invoiceTotals(items, { contingencyPct: 20 });
    expect(t.contingencyCents).toBe(9600);
    expect(t.totalCents).toBe(57600);
  });

  it("rounds cost to whole cents", () => {
    // 1.5h × 1.2 × R$33,33 = 59.994 cents → 5999
    expect(itemTotals(hourly(1.5, "medium", 3333)).costCents).toBe(5999);
    expect(
      invoiceTotals([hourly(1, "low", 1001)], { contingencyPct: 15 })
        .contingencyCents,
    ).toBe(150);
  });

  it("rounds work days up", () => {
    expect(invoiceTotals([hourly(8.1)]).workDays).toBe(2);
    expect(invoiceTotals([hourly(8)]).workDays).toBe(1);
    // 20 × 0.4h sums to 8.000000000000002 in float; must stay 1 day
    const tiny = Array.from({ length: 20 }, () => hourly(0.4));
    expect(invoiceTotals(tiny).workDays).toBe(1);
  });

  it("counts fixed items in money but not in hours", () => {
    const t = invoiceTotals([
      hourly(8, "medium"),
      { type: "fixed", quantity: 2, unitPriceCents: 3000 },
    ]);
    expect(t.totalHours).toBe(9.6);
    expect(t.baseCents).toBe(54000);
  });

  // Base R$480 (8h medium × R$50): every case below derives from it.
  const base = [hourly(8, "medium")];

  it("applies a percent discount before contingency", () => {
    const t = invoiceTotals(base, { discountValue: 10, contingencyPct: 20 });
    expect(t.discountCents).toBe(4800);
    expect(t.contingencyCents).toBe(8640); // 20% of 43200
    expect(t.totalCents).toBe(51840);
  });

  it("caps a fixed discount at the base", () => {
    const t = invoiceTotals(base, {
      discountType: "fixed",
      discountValue: 99_999_00,
    });
    expect(t.discountCents).toBe(48000);
    expect(t.totalCents).toBe(0);
  });

  it("adds or withholds tax on the discounted value plus contingency", () => {
    const adj = {
      discountType: "fixed",
      discountValue: 8000,
      contingencyPct: 10,
      taxPct: 5,
    } as const;
    // 48000 − 8000 = 40000; +10% = 44000; 5% tax = 2200
    expect(invoiceTotals(base, { ...adj, taxMode: "add" })).toMatchObject({
      taxCents: 2200,
      totalCents: 46200,
    });
    expect(invoiceTotals(base, { ...adj, taxMode: "withhold" })).toMatchObject({
      taxCents: 2200,
      totalCents: 41800,
    });
  });
});
