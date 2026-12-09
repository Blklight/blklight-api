import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db, type DbTransaction } from '../../db/index';
import { documents, documentStyles, documentTypes } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';
import { organizations } from '../organizations/organizations.schema';
import { AppError, NotFoundError } from '../../utils/errors';
import { contractFiles, contracts, type ContractRow } from './contracts.schema';
import { contractHash, emptyData, isExpired } from './contracts.rules';
import { guessIdType, normalizeTaxId, partyIdType } from './contracts.tax-id';
import type {
  Contract,
  ContractData,
  ContractEventType,
  ContractStatus,
  PublicContract,
} from './contracts.types';
import type { ContractFieldsBody, DeclineBody, SignBody } from './contracts.zod';

/** Domain errors; codes match the front's ContractApiError. */
const contractError = (code: string, status = 409) => new AppError(code, code, status);

type Db = typeof db | DbTransaction;

const docColumns = {
  id: documents.id,
  title: documents.title,
  content: documents.content,
  organizationId: documents.organizationId,
};
type Doc = { id: string; title: string; content: unknown; organizationId: string | null };

const isContractOf = (profileId: string) =>
  and(eq(documentTypes.name, 'contract'), isNull(documents.deletedAt), eq(documents.authorId, profileId));

/** Contract-type, not deleted, written by the caller. Anyone else gets 404. */
async function loadDoc(tx: Db, profileId: string, documentId: string): Promise<Doc> {
  const [doc] = await tx
    .select(docColumns)
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .where(and(eq(documents.id, documentId), isContractOf(profileId)))
    .limit(1);
  if (!doc) throw new NotFoundError('Contract not found');
  return doc;
}

const dataOf = (row: ContractRow | null): ContractData => ({ ...emptyData(), ...((row?.data as Partial<ContractData>) ?? {}) });

function toContract(doc: Doc, row: ContractRow | null): Contract {
  const data = dataOf(row);
  const status = (row?.status ?? 'draft') as ContractStatus;
  return {
    ...data,
    documentId: doc.id,
    title: doc.title,
    organizationId: doc.organizationId,
    status,
    publicToken: row?.publicToken ?? null,
    version: row?.version ?? 0,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    expired: data.snapshot ? isExpired(status, data.snapshot.fields) : false,
    outdated: data.snapshot ? contractHash(doc.title, doc.content, data.fields) !== data.snapshot.hash : false,
  };
}

const log = (data: ContractData, type: ContractEventType, detail?: string) => {
  const at = new Date().toISOString();
  data.events.push(detail ? { type, at, detail } : { type, at });
};

const randomToken = () => randomBytes(24).toString('base64url');

interface State {
  status: ContractStatus;
  publicToken: string | null;
  version: number;
  data: ContractData;
}

/**
 * Lock the contract row of a document (created on first write), apply `fn`, save.
 * Every owner write goes through here, so access and persistence rules live once.
 */
async function mutate(
  profileId: string,
  documentId: string,
  fn: (state: State, doc: Doc, tx: DbTransaction) => Promise<void> | void
): Promise<Contract> {
  return db.transaction(async (tx) => {
    const doc = await loadDoc(tx, profileId, documentId);
    await tx
      .insert(contracts)
      .values({ id: createId(), documentId, data: emptyData() })
      .onConflictDoNothing({ target: contracts.documentId });
    const [row] = await tx.select().from(contracts).where(eq(contracts.documentId, documentId)).for('update').limit(1);
    const state: State = { status: row!.status as ContractStatus, publicToken: row!.publicToken, version: row!.version, data: dataOf(row!) };
    await fn(state, doc, tx);
    const [saved] = await tx
      .update(contracts)
      .set({ ...state, updatedAt: new Date() })
      .where(eq(contracts.id, row!.id))
      .returning();
    return toContract(doc, saved!);
  });
}

// ── Owner ─────────────────────────────────────────────────────────────────

/** Every contract document of the caller, sent or not, newest first. */
export async function listContracts(profileId: string): Promise<Contract[]> {
  const rows = await db
    .select({ doc: docColumns, row: contracts })
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .leftJoin(contracts, eq(contracts.documentId, documents.id))
    .where(isContractOf(profileId))
    .orderBy(desc(documents.updatedAt));
  return rows.map(({ doc, row }) => toContract(doc, row));
}

export async function getContract(profileId: string, documentId: string): Promise<Contract> {
  const doc = await loadDoc(db, profileId, documentId);
  const [row] = await db.select().from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
  return toContract(doc, row ?? null);
}

/** Fields stay editable after send: the frozen copy is what counts, and `outdated` flags the drift. */
export function saveFields(profileId: string, documentId: string, fields: ContractFieldsBody) {
  return mutate(profileId, documentId, (state) => {
    state.data.fields = fields;
  });
}

/** Freezes title, content, style and fields as a new version; earlier signatures stay in the history. */
export function sendContract(profileId: string, documentId: string) {
  return mutate(profileId, documentId, async (state, doc, tx) => {
    const { fields } = state.data;
    if (!fields.parties.some((p) => p.role === 'client')) throw contractError('MISSING_CLIENT_PARTY', 422);
    const [style] = await tx.select().from(documentStyles).where(eq(documentStyles.documentId, doc.id)).limit(1);
    const { id: _id, documentId: _doc, updatedAt: _at, ...frozenStyle } = style ?? ({} as Record<string, unknown>);
    const [author] = await tx
      .select({ username: profiles.username, displayName: profiles.displayName })
      .from(profiles)
      .innerJoin(documents, eq(documents.authorId, profiles.id))
      .where(eq(documents.id, doc.id))
      .limit(1);
    const [org] = doc.organizationId
      ? await tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, doc.organizationId)).limit(1)
      : [];
    state.version += 1;
    state.status = 'sent';
    state.publicToken ??= randomToken();
    state.data.declineReason = null;
    state.data.snapshot = {
      version: state.version,
      title: doc.title,
      content: doc.content,
      style: style ? frozenStyle : null,
      author: author!,
      organization: org ?? null,
      fields,
      hash: contractHash(doc.title, doc.content, fields),
      sentAt: new Date().toISOString(),
    };
    log(state.data, 'sent', `v${state.version}`);
  });
}

export function setPublicLink(profileId: string, documentId: string, action: 'revoke' | 'regenerate') {
  return mutate(profileId, documentId, (state) => {
    if (!state.data.snapshot) throw contractError('INVALID_TRANSITION');
    state.publicToken = action === 'regenerate' ? randomToken() : null;
    log(state.data, action === 'regenerate' ? 'link_regenerated' : 'link_revoked');
  });
}

const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** The owner attaches the current version signed outside (gov.br etc.); the contract counts as signed. */
export function attachExternalPdf(profileId: string, documentId: string, file: { fileName: string; data: Buffer }) {
  if (file.data.length > MAX_PDF_BYTES) throw contractError('FILE_TOO_LARGE', 413);
  if (file.data.subarray(0, 5).toString('latin1') !== '%PDF-') throw contractError('NOT_A_PDF', 422);
  return mutate(profileId, documentId, async (state, _doc, tx) => {
    const snapshot = state.data.snapshot;
    if (!snapshot || (state.status !== 'sent' && state.status !== 'signed')) throw contractError('INVALID_TRANSITION');
    const [row] = await tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
    const fileId = createId();
    const fileName = file.fileName.replace(/[^\w.\- ]/g, '_').slice(0, 200) || 'contrato-assinado.pdf';
    const digitallySigned = file.data.includes('/ByteRange');
    await tx.insert(contractFiles).values({
      id: fileId,
      contractId: row!.id,
      version: snapshot.version,
      fileName,
      bytes: file.data.length,
      digitallySigned,
      data: file.data,
    });
    state.status = 'signed';
    state.data.external.push({ version: snapshot.version, hash: snapshot.hash, fileId, fileName, digitallySigned, at: new Date().toISOString() });
    log(state.data, 'external_signed', fileName);
  });
}

export async function getExternalPdf(profileId: string, documentId: string, fileId: string) {
  await loadDoc(db, profileId, documentId);
  const [file] = await db
    .select({ fileName: contractFiles.fileName, data: contractFiles.data })
    .from(contractFiles)
    .innerJoin(contracts, eq(contractFiles.contractId, contracts.id))
    .where(and(eq(contractFiles.id, fileId), eq(contracts.documentId, documentId)))
    .limit(1);
  if (!file) throw new NotFoundError('File not found');
  return file;
}

/**
 * Signature of a contract document as it stands now, for an invoice that links it:
 * only when it is signed and the document still matches the signed copy.
 */
export async function currentSignature(tx: Db, documentId: string, title: string, content: unknown) {
  const [row] = await tx.select().from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
  if (!row || row.status !== 'signed') return null;
  const data = dataOf(row);
  const snapshot = data.snapshot;
  if (!snapshot || contractHash(title, content, data.fields) !== snapshot.hash) return null;
  const link = [...data.signatures].reverse().find((s) => s.version === snapshot.version);
  const external = [...data.external].reverse().find((s) => s.version === snapshot.version);
  if (link) return { name: link.name, at: link.at, version: snapshot.version, hash: snapshot.hash, via: 'link' as const };
  if (external) return { name: null, at: external.at, version: snapshot.version, hash: snapshot.hash, via: 'external' as const };
  return null;
}

// ── Public (token only) ───────────────────────────────────────────────────

function toPublic(state: State): PublicContract {
  const snapshot = state.data.snapshot!;
  const signature = [...state.data.signatures].reverse().find((s) => s.version === snapshot.version) ?? null;
  const external = [...state.data.external].reverse().find((s) => s.version === snapshot.version) ?? null;
  return {
    status: state.status,
    expired: isExpired(state.status, snapshot.fields),
    snapshot,
    signature: signature && {
      name: signature.name,
      taxId: signature.taxId,
      idType: signature.idType,
      at: signature.at,
      hash: signature.hash,
      version: signature.version,
    },
    external: external && { at: external.at, hash: external.hash, version: external.version },
  };
}

/** A token exists only after send, so the snapshot is always set here; no events or IPs leak. */
async function withToken<T>(token: string, fn: (state: State, row: ContractRow, tx: DbTransaction) => Promise<T> | T) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(contracts).where(eq(contracts.publicToken, token)).for('update').limit(1);
    if (!row || !(row.data as ContractData).snapshot) throw new NotFoundError('Contract not found');
    const [doc] = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.id, row.documentId), isNull(documents.deletedAt)))
      .limit(1);
    if (!doc) throw new NotFoundError('Contract not found');
    const state: State = { status: row.status as ContractStatus, publicToken: row.publicToken, version: row.version, data: dataOf(row) };
    const result = await fn(state, row, tx);
    await tx.update(contracts).set({ ...state, updatedAt: new Date() }).where(eq(contracts.id, row.id));
    return result;
  });
}

export const getPublicContract = (token: string) => withToken(token, toPublic);

/**
 * Reading is server-rendered without a session, so the browser reports the
 * view separately: the first one by someone other than the author records "viewed".
 */
export function markContractSeen(token: string, viewerProfileId: string | null) {
  return withToken(token, async (state, row, tx) => {
    if (state.data.viewedAt) return;
    const [doc] = await tx.select({ authorId: documents.authorId }).from(documents).where(eq(documents.id, row.documentId)).limit(1);
    if (doc?.authorId === viewerProfileId) return;
    state.data.viewedAt = new Date().toISOString();
    log(state.data, 'viewed');
  });
}

/** Must be signable now; `hash` is the copy the client read, so a resend in between is caught. */
function assertSignable(state: State, hash: string) {
  const snapshot = state.data.snapshot!;
  if (state.status !== 'sent') throw contractError('INVALID_TRANSITION');
  if (isExpired(state.status, snapshot.fields)) throw contractError('EXPIRED');
  if (hash !== snapshot.hash) throw contractError('STALE_COPY');
  return snapshot;
}

export function signContract(token: string, input: SignBody, ip: string, userAgent: string) {
  return withToken(token, (state) => {
    const snapshot = assertSignable(state, input.hash);
    const taxId = normalizeTaxId(input.taxId);
    // A client party with a document binds who may sign: the number must match, whatever its type.
    const expected = snapshot.fields.parties.find((p) => p.role === 'client' && normalizeTaxId(p.taxId));
    if (expected && normalizeTaxId(expected.taxId) !== taxId) throw contractError('TAX_ID_MISMATCH', 422);
    const at = new Date().toISOString();
    state.status = 'signed';
    state.data.signatures.push({
      version: snapshot.version,
      hash: snapshot.hash,
      name: input.name,
      taxId,
      idType: expected ? partyIdType(expected) : guessIdType(taxId),
      at,
      ip,
      userAgent: userAgent.slice(0, 500),
    });
    log(state.data, 'signed', input.name);
    return toPublic(state);
  });
}

export function declineContract(token: string, input: DeclineBody) {
  return withToken(token, (state) => {
    assertSignable(state, input.hash);
    state.status = 'declined';
    state.data.declineReason = input.reason || null;
    log(state.data, 'declined', state.data.declineReason ?? undefined);
    return toPublic(state);
  });
}
