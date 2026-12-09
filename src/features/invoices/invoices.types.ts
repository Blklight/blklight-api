import type { ContractFields } from '../contracts/contracts.types';
// Shared with blklight.github.io/src/features/invoices/types.ts: keep both copies identical (same tests in tests/invoices).
import type { Complexity, DiscountType, TaxMode } from "./invoices.calc";

/** Mirrors the planned blklight-api `invoices` feature; swap mock for apiClient without touching screens. */

export type InvoiceKind = "quote" | "invoice";
export type QuoteStatus = "draft" | "sent" | "approved" | "rejected";
export type BillStatus = "draft" | "sent" | "paid" | "void";
export type InvoiceStatus = QuoteStatus | BillStatus;
/** Stored status plus the ones derived from dates and payments (never stored). */
export type DisplayStatus = InvoiceStatus | "overdue" | "expired" | "partial";
export type ItemType = "hourly" | "fixed";

/**
 * Who owns brand, clients, numbering and documents: the signed-in profile
 * ("me") or one organization ("org:<id>"). Exactly one, never both.
 */
export type OwnerKey = "me" | `org:${string}`;

/** Flat on purpose (easy field array); `hours`/`complexity` are ignored for `fixed`, `quantity` for `hourly`. */
export interface InvoiceItem {
  id: string;
  type: ItemType;
  name: string;
  hours: number;
  complexity: Complexity;
  quantity: number;
  unitPriceCents: number;
}

export const PAPER_TEXTURES = ["none", "dots", "grid"] as const;
export type PaperTextureType = (typeof PAPER_TEXTURES)[number];

export interface BrandProfile {
  logoUrl: string | null;
  businessName: string;
  taxId: string;
  email: string;
  phone: string;
  address: string;
  paymentInstructions: string;
  /** PIX key and the city required by the BR Code; empty key hides the QR. */
  pixKey: string;
  pixCity: string;
  /** Prefills each new document's terms. */
  defaultTerms: string;
  footerNote: string;
  defaultHourlyRateCents: number;
  currency: string;
  /** Overlay on top of the article paper grain; "none" keeps the plain article look. */
  paperTexture: PaperTextureType;
  /** Show the complexity adjustment on the client's document; off keeps the markup private. */
  showComplexity: boolean;
  /** Show contingency as its own line; off folds it into the item prices on the client's document. */
  showContingency: boolean;
}

export interface Client {
  id: string;
  name: string;
  email: string;
  taxId: string;
  address: string;
  notes: string;
}

export type ClientInput = Omit<Client, "id">;

export const PAYMENT_METHODS = [
  "pix",
  "transfer",
  "cash",
  "card",
  "other",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export interface Payment {
  id: string;
  date: string; // YYYY-MM-DD
  amountCents: number;
  method: PaymentMethod;
  note: string;
}

export type PaymentInput = Omit<Payment, "id">;

export type InvoiceEventType =
  | "created"
  | "sent"
  | "viewed"
  | "approved"
  | "rejected"
  | "payment"
  | "paid"
  | "void"
  | "link_revoked"
  | "link_regenerated";

export interface InvoiceEvent {
  type: InvoiceEventType;
  at: string; // ISO timestamp
  detail?: string;
}

/** Proof of the client's acceptance on the public link. */
export interface Approval {
  name: string;
  at: string;
  /** Recorded by the API; the browser mock cannot know it. */
  ip: string | null;
  /** Title of the contract version accepted, when one was linked. */
  contractTitle: string | null;
}

/** Contract frozen at send: the public link serves this copy, never the live document. */
export interface ContractSnapshot {
  documentId: string;
  title: string;
  /** TipTap JSON copied at send; rendered like a published document. Null until the API fills it. */
  content: unknown | null;
  /** Paper style, author, organization and fields at send, so the copy reads like the contract's own link. Absent on invoices sent before. */
  style?: Record<string, unknown> | null;
  author?: { username: string; displayName: string | null };
  organization?: { name: string } | null;
  fields?: ContractFields;
  /** Set when the contract was already signed (link or external PDF) for exactly this copy; the client then skips "Li e aceito". */
  signature?: ContractSignatureRef | null;
}

export interface ContractSignatureRef {
  /** Null when signed outside the platform (attached PDF). */
  name: string | null;
  at: string;
  version: number;
  hash: string;
  via: 'link' | 'external';
}

export interface Invoice {
  id: string;
  owner: OwnerKey;
  kind: InvoiceKind;
  status: InvoiceStatus;
  number: number;
  clientId: string | null;
  projectName: string;
  description: string;
  contingencyPct: number;
  discountType: DiscountType;
  discountValue: number;
  taxLabel: string;
  taxPct: number;
  taxMode: TaxMode;
  hoursPerDay: number;
  currency: string;
  issueDate: string; // YYYY-MM-DD
  dueDate: string | null;
  validUntil: string | null;
  terms: string;
  notes: string;
  items: InvoiceItem[];
  contractDocumentId: string | null;
  contractTitle: string | null;
  contractSnapshot: ContractSnapshot | null;
  payments: Payment[];
  events: InvoiceEvent[];
  approval: Approval | null;
  rejectionReason: string | null;
  publicToken: string | null;
  sourceQuoteId: string | null;
  clientSnapshot: Client | null;
  brandSnapshot: BrandProfile | null;
  totalCentsSnapshot: number | null;
  sentAt: string | null;
  viewedAt: string | null;
  decidedAt: string | null;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Fields the editor may change while the document is a draft. */
export type InvoiceDraftInput = Pick<
  Invoice,
  | "clientId"
  | "projectName"
  | "description"
  | "contingencyPct"
  | "discountType"
  | "discountValue"
  | "taxLabel"
  | "taxPct"
  | "taxMode"
  | "hoursPerDay"
  | "currency"
  | "issueDate"
  | "dueDate"
  | "validUntil"
  | "terms"
  | "notes"
  | "items"
  | "contractDocumentId"
  | "contractTitle"
>;

export type InvoiceFilter =
  | "all"
  | "quotes"
  | "invoices"
  | "pending"
  | "overdue";

export interface CurrencyTotals {
  currency: string;
  receivableCents: number;
  overdueCents: number;
  overdueCount: number;
  receivedThisMonthCents: number;
}

/** Money is never summed across currencies; conversion comes with the API (daily rates). */
export interface InvoiceStats {
  byCurrency: CurrencyTotals[];
  openQuotes: number;
}

/** What the public link exposes: frozen snapshots, no owner, notes or events. */
export interface PublicInvoice {
  kind: InvoiceKind;
  status: InvoiceStatus;
  number: number;
  projectName: string;
  description: string;
  contingencyPct: number;
  discountType: DiscountType;
  discountValue: number;
  taxLabel: string;
  taxPct: number;
  taxMode: TaxMode;
  hoursPerDay: number;
  currency: string;
  issueDate: string;
  dueDate: string | null;
  validUntil: string | null;
  terms: string;
  items: InvoiceItem[];
  client: Client | null;
  brand: BrandProfile | null;
  contract: ContractSnapshot | null;
  paidCents: number;
  approval: Approval | null;
}
