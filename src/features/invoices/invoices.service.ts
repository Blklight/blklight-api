import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db, type DbTransaction } from '../../db/index';
import { organizationMembers } from '../organizations/organizations.schema';
import { documents, documentTypes } from '../documents/documents.schema';
import { AppError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { invoiceBrands, invoiceClients, invoices, type InvoiceRow } from './invoices.schema';
import { contractFieldsOf, currentSignature, frozenLook } from '../contracts/contracts.service';
import {
  addDays,
  canConvert,
  canEdit,
  canManageLink,
  canRecordPayment,
  canSetStatus,
  computeStats,
  isExpired,
  matchesFilter,
  openCents,
  sendBlocker,
  toDocumentView,
  today,
  totalsOf,
} from './invoices.rules';
import type {
  BrandProfile,
  Client,
  Invoice,
  InvoiceEventType,
  InvoiceFilter,
  InvoiceKind,
  OwnerKey,
  PublicInvoice,
} from './invoices.types';
import type { BrandBody, ClientBody, DecisionBody, InvoiceDraftBody, PaymentBody } from './invoices.zod';

/** Domain errors; codes match the front's InvoiceApiError. */
const invoiceError = (code: string, status = 409) => new AppError(code, code, status);

export const EMPTY_BRAND: BrandProfile = {
  logoUrl: null,
  businessName: '',
  taxId: '',
  email: '',
  phone: '',
  address: '',
  paymentInstructions: '',
  pixKey: '',
  pixCity: '',
  defaultTerms: '',
  footerNote: '',
  defaultHourlyRateCents: 5000,
  currency: 'BRL',
  paperTexture: 'none',
  showComplexity: false,
  showContingency: false,
};

type Db = typeof db | DbTransaction;

// ── Owners ────────────────────────────────────────────────────────────────

interface Owner {
  key: OwnerKey;
  profileId: string | null;
  orgId: string | null;
  /** Owners and admins send, settle, void and edit the brand; members draft (FATURAS.md). */
  canManage: boolean;
}

async function orgRole(tx: Db, orgId: string, profileId: string): Promise<string | null> {
  const [m] = await tx
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.orgId, orgId),
        eq(organizationMembers.profileId, profileId),
        eq(organizationMembers.status, 'accepted')
      )
    )
    .limit(1);
  return m?.role ?? null;
}

/** Non-members get 404, never 403: an organization's invoices must not be probed. */
export async function resolveOwner(profileId: string, key: OwnerKey, tx: Db = db): Promise<Owner> {
  if (key === 'me') return { key, profileId, orgId: null, canManage: true };
  const orgId = key.slice(4);
  const role = await orgRole(tx, orgId, profileId);
  if (!role) throw new NotFoundError('Owner not found');
  return { key, profileId: null, orgId, canManage: role === 'owner' || role === 'admin' };
}

const ownerWhere = (
  table: typeof invoices | typeof invoiceClients | typeof invoiceBrands,
  owner: Owner
) =>
  owner.orgId
    ? eq(table.ownerOrgId, owner.orgId)
    : and(eq(table.ownerProfileId, owner.profileId as string), isNull(table.ownerOrgId));

const ownerValues = (owner: Owner) => ({ ownerProfileId: owner.profileId, ownerOrgId: owner.orgId });

async function ownerOfRow(
  tx: Db,
  row: { ownerProfileId: string | null; ownerOrgId: string | null },
  profileId: string
): Promise<Owner> {
  if (row.ownerProfileId) {
    if (row.ownerProfileId !== profileId) throw new NotFoundError('Invoice not found');
    return { key: 'me', profileId, orgId: null, canManage: true };
  }
  return resolveOwner(profileId, `org:${row.ownerOrgId}` as OwnerKey, tx).catch(() => {
    throw new NotFoundError('Invoice not found');
  });
}

// ── Row mapping ───────────────────────────────────────────────────────────

const INDEXED = ['id', 'owner', 'kind', 'status', 'number', 'clientId', 'contractDocumentId', 'publicToken', 'createdAt', 'updatedAt'] as const;
type Stored = Omit<Invoice, (typeof INDEXED)[number]>;

const toInvoice = (row: InvoiceRow, owner: OwnerKey): Invoice => ({
  ...(row.data as Stored),
  id: row.id,
  owner,
  kind: row.kind as InvoiceKind,
  status: row.status as Invoice['status'],
  number: row.number,
  clientId: row.clientId,
  contractDocumentId: row.contractDocumentId,
  publicToken: row.publicToken,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

function toRow(inv: Invoice) {
  const data: Record<string, unknown> = { ...inv };
  for (const key of INDEXED) delete data[key];
  return {
    kind: inv.kind,
    status: inv.status,
    number: inv.number,
    clientId: inv.clientId,
    contractDocumentId: inv.contractDocumentId,
    publicToken: inv.publicToken,
    data,
    updatedAt: new Date(),
  };
}

const log = (inv: Invoice, type: InvoiceEventType, detail?: string) => {
  const at = new Date().toISOString();
  inv.events.push(detail ? { type, at, detail } : { type, at });
};

const randomToken = () => randomBytes(24).toString('base64url');

/**
 * Load an invoice for update (row lock), check access, apply `fn`, save.
 * Every write goes through here, so access and persistence rules live once.
 */
async function mutateInvoice<T>(
  profileId: string,
  id: string,
  opts: { manage: boolean },
  fn: (inv: Invoice, owner: Owner, tx: DbTransaction) => Promise<T> | T
): Promise<T> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update').limit(1);
    if (!row) throw new NotFoundError('Invoice not found');
    const owner = await ownerOfRow(tx, row, profileId);
    if (opts.manage && !owner.canManage) throw new ForbiddenError('Only owners and admins can do this');
    const inv = toInvoice(row, owner.key);
    const result = await fn(inv, owner, tx);
    await tx.update(invoices).set(toRow(inv)).where(eq(invoices.id, id));
    return result;
  });
}

// ── Brand ─────────────────────────────────────────────────────────────────

async function readBrand(tx: Db, owner: Owner): Promise<BrandProfile> {
  const [row] = await tx.select().from(invoiceBrands).where(ownerWhere(invoiceBrands, owner)).limit(1);
  // Brands stored before a field existed get its default.
  return { ...EMPTY_BRAND, ...((row?.data as Partial<BrandProfile>) ?? {}) };
}

export async function getBrand(profileId: string, key: OwnerKey) {
  return readBrand(db, await resolveOwner(profileId, key));
}

export async function saveBrand(profileId: string, key: OwnerKey, brand: BrandBody) {
  const owner = await resolveOwner(profileId, key);
  if (!owner.canManage) throw new ForbiddenError('Only owners and admins edit the brand');
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ id: invoiceBrands.id }).from(invoiceBrands).where(ownerWhere(invoiceBrands, owner)).limit(1);
    if (row) await tx.update(invoiceBrands).set({ data: brand, updatedAt: new Date() }).where(eq(invoiceBrands.id, row.id));
    else await tx.insert(invoiceBrands).values({ id: createId(), ...ownerValues(owner), data: brand });
    return brand;
  });
}

// ── Clients ───────────────────────────────────────────────────────────────

const toClient = (c: typeof invoiceClients.$inferSelect): Client => ({
  id: c.id,
  name: c.name,
  email: c.email,
  taxId: c.taxId,
  address: c.address,
  notes: c.notes,
});

export async function listClients(profileId: string, key: OwnerKey) {
  const owner = await resolveOwner(profileId, key);
  const rows = await db.select().from(invoiceClients).where(ownerWhere(invoiceClients, owner)).orderBy(invoiceClients.name);
  return rows.map(toClient);
}

export async function createClient(profileId: string, key: OwnerKey, input: ClientBody) {
  const owner = await resolveOwner(profileId, key);
  const [row] = await db.insert(invoiceClients).values({ id: createId(), ...ownerValues(owner), ...input }).returning();
  return toClient(row!);
}

export async function updateClient(profileId: string, key: OwnerKey, id: string, input: ClientBody) {
  const owner = await resolveOwner(profileId, key);
  const [row] = await db
    .update(invoiceClients)
    .set({ ...input, updatedAt: new Date() })
    .where(and(eq(invoiceClients.id, id), ownerWhere(invoiceClients, owner)))
    .returning();
  if (!row) throw new NotFoundError('Client not found');
  return toClient(row);
}

/** Sent documents keep their client snapshot; drafts lose the link (ON DELETE SET NULL). */
export async function deleteClient(profileId: string, key: OwnerKey, id: string) {
  const owner = await resolveOwner(profileId, key);
  if (!owner.canManage) throw new ForbiddenError('Only owners and admins delete clients');
  const deleted = await db
    .delete(invoiceClients)
    .where(and(eq(invoiceClients.id, id), ownerWhere(invoiceClients, owner)))
    .returning({ id: invoiceClients.id });
  if (deleted.length === 0) throw new NotFoundError('Client not found');
}

// ── Invoices ──────────────────────────────────────────────────────────────

// shortcut: lists and stats load every document of the owner and filter in memory; page in SQL past a few thousand rows.
async function ownerInvoices(owner: Owner) {
  const rows = await db.select().from(invoices).where(ownerWhere(invoices, owner)).orderBy(desc(invoices.createdAt));
  return rows.map((r) => toInvoice(r, owner.key));
}

export async function listInvoices(profileId: string, key: OwnerKey, filter: InvoiceFilter) {
  const owner = await resolveOwner(profileId, key);
  return (await ownerInvoices(owner)).filter((i) => matchesFilter(i, filter));
}

export async function getInvoiceStats(profileId: string, key: OwnerKey) {
  return computeStats(await ownerInvoices(await resolveOwner(profileId, key)));
}

export async function getInvoice(profileId: string, id: string) {
  const [row] = await db.select().from(invoices).where(eq(invoices.id, id)).limit(1);
  if (!row) throw new NotFoundError('Invoice not found');
  const owner = await ownerOfRow(db, row, profileId);
  return toInvoice(row, owner.key);
}

function blankInvoice(owner: Owner, kind: InvoiceKind, number: number, brand: BrandProfile, fields: Partial<Invoice>): Invoice {
  const now = new Date().toISOString();
  const issueDate = today();
  return {
    id: createId(),
    owner: owner.key,
    kind,
    status: 'draft',
    number,
    clientId: null,
    projectName: '',
    description: '',
    contingencyPct: kind === 'quote' ? 20 : 0,
    discountType: 'percent',
    discountValue: 0,
    taxLabel: '',
    taxPct: 0,
    taxMode: 'add',
    hoursPerDay: 8,
    currency: brand.currency,
    issueDate,
    dueDate: kind === 'invoice' ? addDays(issueDate, 15) : null,
    validUntil: kind === 'quote' ? addDays(issueDate, 15) : null,
    terms: brand.defaultTerms,
    notes: '',
    items: [],
    contractDocumentId: null,
    contractTitle: null,
    contractSnapshot: null,
    payments: [],
    events: [{ type: 'created', at: now }],
    approval: null,
    rejectionReason: null,
    publicToken: null,
    sourceQuoteId: null,
    clientSnapshot: null,
    brandSnapshot: null,
    totalCentsSnapshot: null,
    sentAt: null,
    viewedAt: null,
    decidedAt: null,
    paidAt: null,
    ...fields,
    createdAt: now,
    updatedAt: now,
  };
}

/** Numbers are per owner and kind; the advisory lock serializes concurrent creates of one owner. */
async function insertNew(tx: DbTransaction, owner: Owner, kind: InvoiceKind, createdBy: string, fields: Partial<Invoice>) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoices:${owner.orgId ?? owner.profileId}`}))`);
  const [last] = await tx
    .select({ max: sql<number>`coalesce(max(${invoices.number}), 0)` })
    .from(invoices)
    .where(and(ownerWhere(invoices, owner), eq(invoices.kind, kind)));
  const inv = blankInvoice(owner, kind, Number(last?.max ?? 0) + 1, await readBrand(tx, owner), fields);
  await tx.insert(invoices).values({ id: inv.id, ...ownerValues(owner), createdBy, ...toRow(inv) });
  return inv;
}

export async function createInvoice(profileId: string, key: OwnerKey, kind: InvoiceKind, projectName: string) {
  const owner = await resolveOwner(profileId, key);
  return db.transaction((tx) => insertNew(tx, owner, kind, profileId, { projectName }));
}

async function assertClientOfOwner(tx: Db, owner: Owner, clientId: string | null) {
  if (!clientId) return;
  const [c] = await tx
    .select({ id: invoiceClients.id })
    .from(invoiceClients)
    .where(and(eq(invoiceClients.id, clientId), ownerWhere(invoiceClients, owner)))
    .limit(1);
  if (!c) throw new NotFoundError('Client not found');
}

/** Contract-type, not deleted, same owner as the invoice; null when any of that fails. */
async function loadContract(tx: Db, owner: Owner, documentId: string) {
  const [doc] = await tx
    .select({ id: documents.id, title: documents.title, content: documents.content, organizationId: documents.organizationId })
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .where(
      and(
        eq(documents.id, documentId),
        eq(documentTypes.name, 'contract'),
        isNull(documents.deletedAt),
        owner.orgId
          ? eq(documents.organizationId, owner.orgId)
          : and(eq(documents.authorId, owner.profileId as string), isNull(documents.organizationId))
      )
    )
    .limit(1);
  return doc ?? null;
}

export function updateInvoice(profileId: string, id: string, input: InvoiceDraftBody) {
  return mutateInvoice(profileId, id, { manage: false }, async (inv, owner, tx) => {
    if (!canEdit(inv)) throw invoiceError('NOT_EDITABLE');
    await assertClientOfOwner(tx, owner, input.clientId);
    if (input.contractDocumentId && !(await loadContract(tx, owner, input.contractDocumentId)))
      throw new NotFoundError('Contract not found');
    Object.assign(inv, input);
    return inv;
  });
}

export async function deleteInvoice(profileId: string, id: string) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update').limit(1);
    if (!row) throw new NotFoundError('Invoice not found');
    await ownerOfRow(tx, row, profileId);
    if (row.status !== 'draft') throw invoiceError('NOT_EDITABLE');
    await tx.delete(invoices).where(eq(invoices.id, id));
  });
}

/** Freezes client, brand, contract and total: the public document never changes after this. */
export function sendInvoice(profileId: string, id: string) {
  return mutateInvoice(profileId, id, { manage: true }, async (inv, owner, tx) => {
    if (inv.status !== 'draft') throw invoiceError('INVALID_TRANSITION');
    const blocker = sendBlocker(inv);
    if (blocker === 'client') throw invoiceError('MISSING_CLIENT', 422);
    if (blocker === 'items') throw invoiceError('MISSING_ITEMS', 422);
    const [client] = await tx
      .select()
      .from(invoiceClients)
      .where(and(eq(invoiceClients.id, inv.clientId as string), ownerWhere(invoiceClients, owner)))
      .limit(1);
    if (!client) throw invoiceError('MISSING_CLIENT', 422);
    const contract = inv.contractDocumentId ? await loadContract(tx, owner, inv.contractDocumentId) : null;
    inv.status = 'sent';
    inv.sentAt = new Date().toISOString();
    inv.publicToken = randomToken();
    inv.clientSnapshot = toClient(client);
    inv.brandSnapshot = await readBrand(tx, owner);
    inv.contractDocumentId = contract?.id ?? null;
    inv.contractTitle = contract?.title ?? null;
    inv.contractSnapshot = contract
      ? {
          documentId: contract.id,
          title: contract.title,
          content: contract.content,
          ...(await frozenLook(tx, contract)),
          fields: await contractFieldsOf(tx, contract.id),
          signature: await currentSignature(tx, contract.id, contract.title, contract.content),
        }
      : null;
    inv.totalCentsSnapshot = totalsOf(inv).totalCents;
    log(inv, 'sent');
    return inv;
  });
}

const copyFields = (src: Invoice): Partial<Invoice> => ({
  clientId: src.clientId,
  projectName: src.projectName,
  description: src.description,
  contingencyPct: src.contingencyPct,
  discountType: src.discountType,
  discountValue: src.discountValue,
  taxLabel: src.taxLabel,
  taxPct: src.taxPct,
  taxMode: src.taxMode,
  hoursPerDay: src.hoursPerDay,
  currency: src.currency,
  terms: src.terms,
  notes: src.notes,
  contractDocumentId: src.contractDocumentId,
  contractTitle: src.contractTitle,
  items: src.items.map((it) => ({ ...it, id: createId() })),
});

export async function duplicateInvoice(profileId: string, id: string) {
  const src = await getInvoice(profileId, id);
  const owner = await resolveOwner(profileId, src.owner);
  return db.transaction((tx) => insertNew(tx, owner, src.kind, profileId, copyFields(src)));
}

/** Approved quote → invoice draft with the same adjustments, so the billed total matches. */
export async function convertQuote(profileId: string, id: string) {
  const quote = await getInvoice(profileId, id);
  const owner = await resolveOwner(profileId, quote.owner);
  if (!owner.canManage) throw new ForbiddenError('Only owners and admins can do this');
  if (!canConvert(quote)) throw invoiceError('INVALID_TRANSITION');
  return db.transaction((tx) => insertNew(tx, owner, 'invoice', profileId, { ...copyFields(quote), sourceQuoteId: quote.id }));
}

/** "paid" by hand settles whatever is still open with one payment dated today. */
export function setInvoiceStatus(profileId: string, id: string, status: 'paid' | 'void') {
  return mutateInvoice(profileId, id, { manage: true }, (inv) => {
    if (!canSetStatus(inv, status)) throw invoiceError('INVALID_TRANSITION');
    if (status === 'paid') {
      const open = openCents(inv);
      if (open > 0) inv.payments.push({ id: createId(), date: today(), amountCents: open, method: 'other', note: '' });
      inv.paidAt = new Date().toISOString();
    }
    inv.status = status;
    log(inv, status);
    return inv;
  });
}

export function recordPayment(profileId: string, id: string, input: PaymentBody) {
  return mutateInvoice(profileId, id, { manage: true }, (inv) => {
    if (!canRecordPayment(inv)) throw invoiceError('INVALID_TRANSITION');
    if (input.amountCents > openCents(inv)) throw invoiceError('INVALID_AMOUNT', 400);
    inv.payments.push({ id: createId(), ...input });
    log(inv, 'payment', String(input.amountCents));
    if (openCents(inv) === 0) {
      inv.status = 'paid';
      inv.paidAt = new Date().toISOString();
      log(inv, 'paid');
    }
    return inv;
  });
}

export function deletePayment(profileId: string, id: string, paymentId: string) {
  return mutateInvoice(profileId, id, { manage: true }, (inv) => {
    if (!canRecordPayment(inv)) throw invoiceError('INVALID_TRANSITION');
    const before = inv.payments.length;
    inv.payments = inv.payments.filter((p) => p.id !== paymentId);
    if (inv.payments.length === before) throw new NotFoundError('Payment not found');
    return inv;
  });
}

export function setPublicLink(profileId: string, id: string, action: 'revoke' | 'regenerate') {
  return mutateInvoice(profileId, id, { manage: true }, (inv) => {
    if (!canManageLink(inv)) throw invoiceError('INVALID_TRANSITION');
    inv.publicToken = action === 'regenerate' ? randomToken() : null;
    log(inv, action === 'regenerate' ? 'link_regenerated' : 'link_revoked');
    return inv;
  });
}

// ── Public (token only) ───────────────────────────────────────────────────

// A token exists only after send, so snapshots are always set here; no owner, notes or events leak.
const toPublic = (inv: Invoice): PublicInvoice => toDocumentView(inv, null, null);

async function withToken<T>(token: string, fn: (inv: Invoice, row: InvoiceRow, tx: DbTransaction) => Promise<T> | T) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(invoices).where(eq(invoices.publicToken, token)).for('update').limit(1);
    if (!row) throw new NotFoundError('Invoice not found');
    const inv = toInvoice(row, row.ownerProfileId ? 'me' : (`org:${row.ownerOrgId}` as OwnerKey));
    const result = await fn(inv, row, tx);
    await tx.update(invoices).set(toRow(inv)).where(eq(invoices.id, row.id));
    return result;
  });
}

/** First read by someone other than the owner records "viewed". */
export function getPublicInvoice(token: string, viewerProfileId: string | null) {
  return withToken(token, async (inv, row, tx) => {
    const isOwner =
      viewerProfileId !== null &&
      (row.ownerProfileId === viewerProfileId ||
        (row.ownerOrgId !== null && (await orgRole(tx, row.ownerOrgId, viewerProfileId)) !== null));
    if (!inv.viewedAt && !isOwner) {
      inv.viewedAt = new Date().toISOString();
      log(inv, 'viewed');
    }
    return toPublic(inv);
  });
}

export function decideQuote(token: string, input: DecisionBody, ip: string) {
  return withToken(token, (inv) => {
    if (inv.kind !== 'quote' || inv.status !== 'sent') throw invoiceError('INVALID_TRANSITION');
    if (isExpired(inv)) throw invoiceError('EXPIRED');
    const at = new Date().toISOString();
    if (input.decision === 'approve') {
      if (inv.contractSnapshot && !inv.contractSnapshot.signature && !input.acceptContract)
        throw invoiceError('CONTRACT_NOT_ACCEPTED', 400);
      inv.status = 'approved';
      inv.approval = { name: input.name, at, ip, contractTitle: inv.contractSnapshot?.title ?? null };
      log(inv, 'approved', input.name);
    } else {
      inv.status = 'rejected';
      inv.rejectionReason = input.reason || null;
      log(inv, 'rejected', inv.rejectionReason ?? undefined);
    }
    inv.decidedAt = at;
    return toPublic(inv);
  });
}
