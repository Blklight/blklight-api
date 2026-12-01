// Shared with blklight.github.io/src/features/invoices/rules.ts: keep both copies identical (same tests in tests/invoices).
import { type Adjustments, type InvoiceItemInput, invoiceTotals } from "./invoices.calc";
import type {
  BrandProfile,
  Client,
  CurrencyTotals,
  DisplayStatus,
  Invoice,
  InvoiceFilter,
  InvoiceItem,
  InvoiceStats,
  InvoiceStatus,
  PublicInvoice,
} from "./invoices.types";

/** Status rules shared by the mock and, later, mirrored in the API service. */

export const toCalcItem = (item: InvoiceItem): InvoiceItemInput =>
  item.type === "fixed"
    ? {
        type: "fixed",
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
      }
    : {
        type: "hourly",
        hours: item.hours,
        complexity: item.complexity,
        unitPriceCents: item.unitPriceCents,
      };

type Totalable = { items: InvoiceItem[] } & Adjustments;

export const totalsOf = (doc: Totalable) =>
  invoiceTotals(doc.items.map(toCalcItem), doc);

/** Snapshot once sent; live total while a draft. */
export const totalCents = (invoice: Invoice) =>
  invoice.totalCentsSnapshot ?? totalsOf(invoice).totalCents;

export const paidCents = (i: Pick<Invoice, "payments">) =>
  i.payments.reduce((sum, p) => sum + p.amountCents, 0);

/** What the client still owes; never negative. */
export const openCents = (i: Invoice) =>
  Math.max(0, totalCents(i) - paidCents(i));

/** Local calendar date as YYYY-MM-DD (toISOString would shift it to UTC). */
export const today = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const addDays = (isoDate: string, days: number) => {
  const d = new Date(`${isoDate}T12:00:00`);
  d.setDate(d.getDate() + days);
  return today(d);
};

/** Whole calendar days from `now` to `date` (both YYYY-MM-DD); negative when past. */
export const daysUntil = (date: string, now = today()) =>
  Math.round(
    (Date.parse(`${date}T12:00:00Z`) - Date.parse(`${now}T12:00:00Z`)) /
      86_400_000,
  );

/** What the document shows: frozen snapshots once sent, live brand/client while a draft. */
export const toDocumentView = (
  i: Invoice,
  brand: BrandProfile | null,
  client: Client | null,
): PublicInvoice => ({
  kind: i.kind,
  status: i.status,
  number: i.number,
  projectName: i.projectName,
  description: i.description,
  contingencyPct: i.contingencyPct,
  discountType: i.discountType,
  discountValue: i.discountValue,
  taxLabel: i.taxLabel,
  taxPct: i.taxPct,
  taxMode: i.taxMode,
  hoursPerDay: i.hoursPerDay,
  currency: i.currency,
  issueDate: i.issueDate,
  dueDate: i.dueDate,
  validUntil: i.validUntil,
  terms: i.terms,
  items: i.items,
  client: i.clientSnapshot ?? client,
  brand: i.brandSnapshot ?? brand,
  contract:
    i.contractSnapshot ??
    (i.contractDocumentId && i.contractTitle
      ? { documentId: i.contractDocumentId, title: i.contractTitle, content: null }
      : null),
  paidCents: paidCents(i),
  approval: i.approval,
});

export const isPending = (i: Pick<Invoice, "kind" | "status">) =>
  i.kind === "invoice" && i.status === "sent";

export const isOverdue = (
  i: Pick<Invoice, "kind" | "status" | "dueDate">,
  now = today(),
) => isPending(i) && !!i.dueDate && i.dueDate < now;

/** A sent quote past its validity can no longer be approved. */
export const isExpired = (
  i: Pick<Invoice, "kind" | "status" | "validUntil">,
  now = today(),
) =>
  i.kind === "quote" &&
  i.status === "sent" &&
  !!i.validUntil &&
  i.validUntil < now;

/** Stored status refined by dates and payments, for badges and filters. */
export function displayStatus(i: Invoice, now = today()): DisplayStatus {
  if (isExpired(i, now)) return "expired";
  if (isOverdue(i, now)) return "overdue";
  if (isPending(i) && paidCents(i) > 0) return "partial";
  return i.status;
}

/** Statuses the owner may set by hand; approve/reject come from the client link. */
const OWNER_TRANSITIONS: Record<string, InvoiceStatus[]> = {
  "invoice:sent": ["paid", "void"],
  "invoice:draft": ["void"],
};

export const canSetStatus = (i: Invoice, to: InvoiceStatus) =>
  (OWNER_TRANSITIONS[`${i.kind}:${i.status}`] ?? []).includes(to);

export const canEdit = (i: Invoice) => i.status === "draft";
export const canConvert = (i: Invoice) =>
  i.kind === "quote" && i.status === "approved";
export const canRecordPayment = (i: Invoice) => isPending(i);
/** The link exists from send on; it can be revoked or replaced while the document is open. */
export const canManageLink = (i: Invoice) =>
  i.status !== "draft" && i.status !== "void";

/** Sending needs a client and at least one item; returns the missing piece or null. */
export const sendBlocker = (i: Invoice): "client" | "items" | null =>
  !i.clientId ? "client" : i.items.length === 0 ? "items" : null;

export const matchesFilter = (i: Invoice, f: InvoiceFilter, now = today()) => {
  switch (f) {
    case "quotes":
      return i.kind === "quote";
    case "invoices":
      return i.kind === "invoice";
    case "pending":
      return isPending(i);
    case "overdue":
      return isOverdue(i, now);
    default:
      return true;
  }
};

/** "A receber" counts what is still open; "recebido" counts payments by their own date. */
export function computeStats(list: Invoice[], now = today()): InvoiceStats {
  const month = now.slice(0, 7);
  const byCurrency = new Map<string, CurrencyTotals>();
  const bucket = (currency: string) => {
    let b = byCurrency.get(currency);
    if (!b) {
      b = {
        currency,
        receivableCents: 0,
        overdueCents: 0,
        overdueCount: 0,
        receivedThisMonthCents: 0,
      };
      byCurrency.set(currency, b);
    }
    return b;
  };
  let openQuotes = 0;
  for (const i of list) {
    if (isPending(i)) bucket(i.currency).receivableCents += openCents(i);
    if (isOverdue(i, now)) {
      const b = bucket(i.currency);
      b.overdueCents += openCents(i);
      b.overdueCount++;
    }
    for (const p of i.payments)
      if (p.date.slice(0, 7) === month)
        bucket(i.currency).receivedThisMonthCents += p.amountCents;
    if (i.kind === "quote" && i.status === "sent" && !isExpired(i, now))
      openQuotes++;
  }
  return { byCurrency: [...byCurrency.values()], openQuotes };
}
