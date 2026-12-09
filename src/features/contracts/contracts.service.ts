import { createHash, randomBytes, randomInt } from 'node:crypto';
import { and, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db, type DbTransaction } from '../../db/index';
import { documents, documentStyles, documentTypes } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';
import { organizations } from '../organizations/organizations.schema';
import { AppError, NotFoundError } from '../../utils/errors';
import { features } from '../../config/features';
import { sendEmailNow } from '../email/email.service';
import { renderSignCodeEmail } from '../email/email.templates';
import { contractFiles, contractSeals, contracts, contractSignCodes, contractSigners, type ContractRow, type ContractSignerRow } from './contracts.schema';
import { maskDocument, newSealCode, sealRecord, verifySeal } from './contracts.seal';
import { stamp, type Timestamp } from './contracts.tsa';
import { canonicalJson, contractHash, emptyData, isExpired } from './contracts.rules';
import { formatDocument, guessIdType, normalizeTaxId, partyIdType } from './contracts.tax-id';
import type {
  Contract,
  ContractData,
  ContractEventType,
  ContractFields,
  ContractSigner,
  ContractSnapshot,
  ContractStatus,
  ContractToSign,
  Party,
  PublicContract,
  PublicSeal,
  PublicSignature,
  SealRecord,
} from './contracts.types';
import type { CodeRequestBody, ContractFieldsBody, DeclineBody, SignBody } from './contracts.zod';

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

/** This version's signature of each party, by party id. */
function signedBy(data: ContractData) {
  const snapshot = data.snapshot;
  const map = new Map<string, ContractData['signatures'][number]>();
  if (!snapshot) return map;
  for (const s of data.signatures) if (s.version === snapshot.version && s.partyId) map.set(s.partyId, s);
  return map;
}

function toContract(doc: Doc, row: ContractRow | null, signerRows: ContractSignerRow[] = [], usernames = new Map<string, string>()): Contract {
  const data = dataOf(row);
  const status = (row?.status ?? 'draft') as ContractStatus;
  const signed = signedBy(data);
  const expected = data.snapshot?.signers ?? [];
  const signers: ContractSigner[] = signerRows
    .filter((r) => expected.includes(r.partyId))
    .map((r) => ({
      partyId: r.partyId,
      token: r.token,
      username: (r.profileId && usernames.get(r.profileId)) || null,
      signedAt: signed.get(r.partyId)?.at ?? null,
    }));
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
    emailCodeAvailable: features.email,
    outdated: data.snapshot ? contractHash(doc.title, doc.content, data.fields) !== data.snapshot.hash : false,
    progress: { signed: expected.filter((id) => signed.has(id)).length, total: expected.length },
    signers,
  };
}

/** The signer rows of a contract, with the usernames of their accounts. */
async function loadSigners(tx: Db, contractId: string) {
  const rows = await tx.select().from(contractSigners).where(eq(contractSigners.contractId, contractId));
  const ids = rows.map((r) => r.profileId).filter((id): id is string => !!id);
  const names = ids.length
    ? await tx.select({ id: profiles.id, username: profiles.username }).from(profiles).where(inArray(profiles.id, ids))
    : [];
  return { rows, usernames: new Map(names.map((n) => [n.id, n.username])) };
}

/** Parties keep a stable id: signature areas and signers point to it. */
const withPartyIds = (fields: ContractFields): ContractFields => ({
  ...fields,
  parties: fields.parties.map((p) => (p.id ? p : { ...p, id: createId() })),
});

/**
 * The parties that sign on the platform: those with a platform signature area
 * in the text (areas point to a party id, or to its index in older drafts).
 * With none, the client signs, as before areas existed.
 */
export function signingParties(content: unknown, parties: Party[]): string[] {
  const ids = new Set<string>();
  const nodes = (content as { content?: { type?: string; attrs?: Record<string, unknown> }[] } | null)?.content ?? [];
  for (const node of nodes) {
    if (node.type !== 'signatureArea' || (node.attrs?.mode ?? 'platform') !== 'platform') continue;
    const ref = node.attrs?.party;
    const party = typeof ref === 'string' ? parties.find((p) => p.id === ref) : typeof ref === 'number' ? parties[ref] : undefined;
    if (party?.id) ids.add(party.id);
  }
  if (ids.size === 0) {
    const client = parties.find((p) => p.role === 'client');
    if (client?.id) ids.add(client.id);
  }
  return [...ids];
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
    const { rows, usernames } = await loadSigners(tx, row!.id);
    return toContract(doc, saved!, rows, usernames);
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
  const ids = rows.flatMap(({ row }) => (row ? [row.id] : []));
  const signerRows = ids.length ? await db.select().from(contractSigners).where(inArray(contractSigners.contractId, ids)) : [];
  const profileIds = signerRows.map((r) => r.profileId).filter((id): id is string => !!id);
  const names = profileIds.length
    ? await db.select({ id: profiles.id, username: profiles.username }).from(profiles).where(inArray(profiles.id, profileIds))
    : [];
  const usernames = new Map(names.map((n) => [n.id, n.username]));
  return rows.map(({ doc, row }) => toContract(doc, row, signerRows.filter((r) => r.contractId === row?.id), usernames));
}

export async function getContract(profileId: string, documentId: string): Promise<Contract> {
  const doc = await loadDoc(db, profileId, documentId);
  const [row] = await db.select().from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
  if (!row) return toContract(doc, null);
  const { rows, usernames } = await loadSigners(db, row.id);
  return toContract(doc, row, rows, usernames);
}

/** Fields stay editable after send: the frozen copy is what counts, and `outdated` flags the drift. */
export function saveFields(profileId: string, documentId: string, fields: ContractFieldsBody) {
  return mutate(profileId, documentId, (state) => {
    state.data.fields = withPartyIds(fields);
  });
}

/** Freezes title, content, style and fields as a new version; earlier signatures stay in the history. */
export function sendContract(profileId: string, documentId: string) {
  return mutate(profileId, documentId, async (state, doc, tx) => {
    const fields = withPartyIds(state.data.fields);
    state.data.fields = fields;
    if (!fields.parties.some((p) => p.role === 'client')) throw contractError('MISSING_CLIENT_PARTY', 422);
    const signerIds = signingParties(doc.content, fields.parties);
    if (!features.email && fields.parties.some((p) => p.emailCode && p.id && signerIds.includes(p.id))) throw contractError('EMAIL_UNAVAILABLE', 503);
    await syncSigners(tx, documentId, signerIds, fields.parties);
    const { style, author, organization } = await frozenLook(tx, doc);
    state.version += 1;
    state.status = 'sent';
    state.publicToken ??= randomToken();
    state.data.declineReason = null;
    state.data.snapshot = {
      version: state.version,
      title: doc.title,
      content: doc.content,
      style,
      author,
      organization,
      fields,
      hash: contractHash(doc.title, doc.content, fields),
      sentAt: new Date().toISOString(),
      signers: signerIds,
    };
    log(state.data, 'sent', `v${state.version}`);
  });
}

/** What a frozen copy keeps besides the text: the paper style (no ids), author and organization. */
export async function frozenLook(tx: Db, doc: { id: string; organizationId: string | null }) {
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
  return { style: style ? frozenStyle : null, author: author!, organization: org ?? null };
}

/** A contract document's current fields (parties, value, dates), with party ids. */
export async function contractFieldsOf(tx: Db, documentId: string): Promise<ContractFields> {
  const [row] = await tx.select().from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
  return withPartyIds(dataOf(row ?? null).fields);
}

/**
 * One signer row per signing party: links survive resends, the account follows
 * the party's username (which must exist), parties that no longer sign go.
 */
async function syncSigners(tx: DbTransaction, documentId: string, partyIds: string[], parties: Party[]) {
  const [row] = await tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
  const contractId = row!.id;
  for (const partyId of partyIds) {
    const username = parties.find((p) => p.id === partyId)?.username;
    let profileId: string | null = null;
    if (username) {
      const [profile] = await tx.select({ id: profiles.id }).from(profiles).where(eq(profiles.username, username)).limit(1);
      if (!profile) throw contractError('SIGNER_NOT_FOUND', 422);
      profileId = profile.id;
    }
    await tx
      .insert(contractSigners)
      .values({ id: createId(), contractId, partyId, profileId, token: randomToken() })
      .onConflictDoUpdate({ target: [contractSigners.contractId, contractSigners.partyId], set: { profileId } });
  }
  await tx
    .delete(contractSigners)
    .where(
      partyIds.length
        ? and(eq(contractSigners.contractId, contractId), notInArray(contractSigners.partyId, partyIds))
        : eq(contractSigners.contractId, contractId)
    );
  // A revoked link comes back on resend.
  const revoked = await tx
    .select({ id: contractSigners.id })
    .from(contractSigners)
    .where(and(eq(contractSigners.contractId, contractId), isNull(contractSigners.token)));
  for (const r of revoked) await tx.update(contractSigners).set({ token: randomToken() }).where(eq(contractSigners.id, r.id));
}

/**
 * Seals the current version: a record of who signed it (documents masked) or of
 * the attached PDF, signed with the platform key. No key configured: nothing.
 */
async function sealVersion(tx: DbTransaction, contractId: string, data: ContractData, external: SealRecord['external'] = null) {
  const snapshot = data.snapshot!;
  const signed = signedBy(data);
  const code = newSealCode();
  const record: SealRecord = {
    v: 1,
    code,
    kind: external ? 'external' : 'platform',
    contract: { title: snapshot.title, version: snapshot.version, hash: snapshot.hash, sentAt: snapshot.sentAt },
    author: snapshot.author.displayName ?? `@${snapshot.author.username}`,
    organization: snapshot.organization?.name ?? null,
    signers: (snapshot.signers ?? []).flatMap((partyId) => {
      const s = signed.get(partyId);
      if (!s) return [];
      const party = snapshot.fields.parties.find((p) => p.id === partyId);
      const idType = s.idType ?? guessIdType(s.taxId);
      return [{ role: party?.role ?? 'client', party: party?.name ?? '', name: s.name, document: maskDocument(formatDocument(s.taxId, idType)), idType, at: s.at, ...(s.emailVerified ? { emailVerified: s.emailVerified } : {}) }];
    }),
    external,
    sealedAt: new Date().toISOString(),
  };
  const sealed = sealRecord(record);
  if (!sealed) return;
  await tx.insert(contractSeals).values({ code, contractId, version: snapshot.version, record, signature: sealed.signature, keyId: sealed.keyId });
  data.seals = [...(data.seals ?? []), { code, version: snapshot.version, kind: record.kind, at: record.sealedAt }];
  log(data, 'sealed', code);
}

export function setPublicLink(profileId: string, documentId: string, action: 'revoke' | 'regenerate') {
  return mutate(profileId, documentId, async (state, _doc, tx) => {
    if (!state.data.snapshot) throw contractError('INVALID_TRANSITION');
    state.publicToken = action === 'regenerate' ? randomToken() : null;
    const [row] = await tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.documentId, documentId)).limit(1);
    const signers = await tx.select({ id: contractSigners.id }).from(contractSigners).where(eq(contractSigners.contractId, row!.id));
    for (const signer of signers)
      await tx
        .update(contractSigners)
        .set({ token: action === 'regenerate' ? randomToken() : null })
        .where(eq(contractSigners.id, signer.id));
    log(state.data, action === 'regenerate' ? 'link_regenerated' : 'link_revoked');
  });
}

const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** The owner attaches the current version signed outside (gov.br etc.); the contract counts as signed. */
export async function attachExternalPdf(profileId: string, documentId: string, file: { fileName: string; data: Buffer }) {
  const contract = await attachExternalPdfTx(profileId, documentId, file);
  stampLater(contract.seals?.at(-1)?.code);
  return contract;
}

function attachExternalPdfTx(profileId: string, documentId: string, file: { fileName: string; data: Buffer }) {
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
    const sha256 = createHash('sha256').update(file.data).digest('hex');
    await sealVersion(tx, row!.id, state.data, { fileName, sha256, digitallySigned });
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
  const client = snapshot.fields.parties.find((p) => p.role === 'client');
  const ofVersion = [...data.signatures].reverse().filter((s) => s.version === snapshot.version);
  const link = ofVersion.find((s) => client?.id && s.partyId === client.id) ?? ofVersion[0];
  const external = [...data.external].reverse().find((s) => s.version === snapshot.version);
  if (link) return { name: link.name, at: link.at, version: snapshot.version, hash: snapshot.hash, via: 'link' as const };
  if (external) return { name: null, at: external.at, version: snapshot.version, hash: snapshot.hash, via: 'external' as const };
  return null;
}

// ── Public (token only) ───────────────────────────────────────────────────

const publicSignature = (s: ContractData['signatures'][number]): PublicSignature => ({
  name: s.name,
  taxId: s.taxId,
  idType: s.idType,
  at: s.at,
  hash: s.hash,
  version: s.version,
  partyId: s.partyId,
});

function toPublic(state: State, signer: Signer | null): PublicContract {
  const snapshot = state.data.snapshot!;
  const signature = [...state.data.signatures].reverse().find((s) => s.version === snapshot.version) ?? null;
  const external = [...state.data.external].reverse().find((s) => s.version === snapshot.version) ?? null;
  const signed = signedBy(state.data);
  return {
    status: state.status,
    expired: isExpired(state.status, snapshot.fields),
    snapshot,
    signature: signature && publicSignature(signature),
    signatures: (snapshot.signers ?? []).map((partyId) => {
      const s = signed.get(partyId);
      return { partyId, signature: s ? publicSignature(s) : null };
    }),
    me: signer && {
      partyId: signer.partyId,
      username: signer.username,
      email: (() => {
        const party = snapshot.fields.parties.find((p) => p.id === signer.partyId);
        return party?.emailCode && party.email ? maskEmail(party.email) : null;
      })(),
    },
    external: external && { at: external.at, hash: external.hash, version: external.version },
    seal: [...(state.data.seals ?? [])].reverse().find((s) => s.version === snapshot.version) ?? null,
  };
}

interface Signer {
  partyId: string;
  profileId: string | null;
  username: string | null;
}

/**
 * A link is a signer's token (signs for that party) or the contract's own
 * token (view only). Tokens exist only after send, so the snapshot is set; no
 * events or IPs leak.
 */
async function withToken<T>(token: string, fn: (state: State, signer: Signer | null, row: ContractRow, tx: DbTransaction) => Promise<T> | T) {
  return db.transaction(async (tx) => {
    const [bySigner] = await tx
      .select({ contractId: contractSigners.contractId, partyId: contractSigners.partyId, profileId: contractSigners.profileId, username: profiles.username })
      .from(contractSigners)
      .leftJoin(profiles, eq(profiles.id, contractSigners.profileId))
      .where(eq(contractSigners.token, token))
      .limit(1);
    const [row] = await tx
      .select()
      .from(contracts)
      .where(bySigner ? eq(contracts.id, bySigner.contractId) : eq(contracts.publicToken, token))
      .for('update')
      .limit(1);
    if (!row || !(row.data as ContractData).snapshot) throw new NotFoundError('Contract not found');
    const [doc] = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.id, row.documentId), isNull(documents.deletedAt)))
      .limit(1);
    if (!doc) throw new NotFoundError('Contract not found');
    const state: State = { status: row.status as ContractStatus, publicToken: row.publicToken, version: row.version, data: dataOf(row) };
    const signer = bySigner ? { partyId: bySigner.partyId, profileId: bySigner.profileId, username: bySigner.username ?? null } : null;
    const result = await fn(state, signer, row, tx);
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
  return withToken(token, async (state, _signer, row, tx) => {
    if (state.data.viewedAt) return;
    const [doc] = await tx.select({ authorId: documents.authorId }).from(documents).where(eq(documents.id, row.documentId)).limit(1);
    if (doc?.authorId === viewerProfileId) return;
    state.data.viewedAt = new Date().toISOString();
    log(state.data, 'viewed');
  });
}

/** Must be signable now by this link's party; `hash` is the copy read, so a resend in between is caught. */
function assertSignable(state: State, signer: Signer | null, viewerProfileId: string | null, hash: string): ContractSnapshot {
  const snapshot = state.data.snapshot!;
  if (state.status !== 'sent') throw contractError('INVALID_TRANSITION');
  if (!signer || !(snapshot.signers ?? []).includes(signer.partyId)) throw contractError('NOT_A_SIGNER', 403);
  if (signer.profileId && signer.profileId !== viewerProfileId) throw contractError('SIGNER_LOGIN_REQUIRED', 403);
  if (isExpired(state.status, snapshot.fields)) throw contractError('EXPIRED');
  if (hash !== snapshot.hash) throw contractError('STALE_COPY');
  return snapshot;
}

export async function signContract(token: string, input: SignBody, viewerProfileId: string | null, ip: string, userAgent: string) {
  const view = await signContractTx(token, input, viewerProfileId, ip, userAgent);
  stampLater(view.seal?.code);
  return view;
}

function signContractTx(token: string, input: SignBody, viewerProfileId: string | null, ip: string, userAgent: string) {
  return withToken(token, async (state, signer, row, tx) => {
    const snapshot = assertSignable(state, signer, viewerProfileId, input.hash);
    const partyId = signer!.partyId;
    if (signedBy(state.data).has(partyId)) throw contractError('INVALID_TRANSITION');
    const party = snapshot.fields.parties.find((p) => p.id === partyId);
    const taxId = normalizeTaxId(input.taxId);
    // A party with a document binds who may sign for it: the number must match, whatever its type.
    if (party && normalizeTaxId(party.taxId) && normalizeTaxId(party.taxId) !== taxId) throw contractError('TAX_ID_MISMATCH', 422);
    const emailVerified = party?.emailCode ? await checkSignCode(tx, row.id, partyId, snapshot.version, input.code, party.email) : undefined;
    state.data.signatures.push({
      version: snapshot.version,
      hash: snapshot.hash,
      name: input.name,
      taxId,
      idType: party && normalizeTaxId(party.taxId) ? partyIdType(party) : guessIdType(taxId),
      partyId,
      ...(emailVerified ? { emailVerified } : {}),
      at: new Date().toISOString(),
      ip,
      userAgent: userAgent.slice(0, 500),
    });
    const signed = signedBy(state.data);
    log(state.data, 'signed', input.name);
    if ((snapshot.signers ?? []).every((id) => signed.has(id))) {
      state.status = 'signed';
      await sealVersion(tx, row.id, state.data);
    }
    return toPublic(state, signer);
  });
}

const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const CODE_RESEND_SECONDS = 60;

const codeHash = (contractId: string, partyId: string, code: string) =>
  createHash('sha256').update(`${contractId}:${partyId}:${code}`).digest('hex');

/** "ma•••@acme.example": enough to recognize the address, not to harvest it. */
export const maskEmail = (email: string) => {
  const [user = '', domain = ''] = email.split('@');
  return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(3, user.length - 2)))}@${domain}`;
};

/**
 * The code must be this version's, fresh, and right. A wrong code counts on
 * its own connection: the signing transaction rolls back when it throws.
 * Returns the masked address the code went to.
 */
async function checkSignCode(tx: DbTransaction, contractId: string, partyId: string, version: number, code: string | undefined, email: string) {
  if (!code) throw contractError('EMAIL_CODE_REQUIRED', 422);
  const [entry] = await tx
    .select()
    .from(contractSignCodes)
    .where(and(eq(contractSignCodes.contractId, contractId), eq(contractSignCodes.partyId, partyId)))
    .limit(1);
  if (!entry || entry.version !== version || entry.expiresAt < new Date() || entry.tries >= CODE_TRIES) throw contractError('EMAIL_CODE_EXPIRED', 422);
  if (entry.codeHash !== codeHash(contractId, partyId, code)) {
    await db
      .update(contractSignCodes)
      .set({ tries: sql`${contractSignCodes.tries} + 1` })
      .where(and(eq(contractSignCodes.contractId, contractId), eq(contractSignCodes.partyId, partyId)));
    throw contractError('EMAIL_CODE_INVALID', 422);
  }
  await tx.delete(contractSignCodes).where(and(eq(contractSignCodes.contractId, contractId), eq(contractSignCodes.partyId, partyId)));
  return maskEmail(email);
}

/** Emails a 6-digit code to the link's party, when it signs with one. One per minute; a new code replaces the last. */
export async function requestSignCode(token: string, input: CodeRequestBody, viewerProfileId: string | null) {
  const pending = await withToken(token, async (state, signer, row, tx) => {
    const snapshot = assertSignable(state, signer, viewerProfileId, input.hash);
    const party = snapshot.fields.parties.find((p) => p.id === signer!.partyId);
    if (!party?.emailCode || !party.email) throw contractError('EMAIL_CODE_NOT_USED', 422);
    if (signedBy(state.data).has(signer!.partyId)) throw contractError('INVALID_TRANSITION');
    if (!features.email) throw contractError('EMAIL_UNAVAILABLE', 503);
    const [last] = await tx
      .select({ sentAt: contractSignCodes.sentAt })
      .from(contractSignCodes)
      .where(and(eq(contractSignCodes.contractId, row.id), eq(contractSignCodes.partyId, signer!.partyId)))
      .limit(1);
    if (last && Date.now() - last.sentAt.getTime() < CODE_RESEND_SECONDS * 1000) throw contractError('EMAIL_CODE_TOO_SOON', 429);
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const values = {
      version: snapshot.version,
      codeHash: codeHash(row.id, signer!.partyId, code),
      tries: 0,
      expiresAt: new Date(Date.now() + CODE_MINUTES * 60 * 1000),
      sentAt: new Date(),
    };
    await tx
      .insert(contractSignCodes)
      .values({ contractId: row.id, partyId: signer!.partyId, ...values })
      .onConflictDoUpdate({ target: [contractSignCodes.contractId, contractSignCodes.partyId], set: values });
    return { code, to: party.email, title: snapshot.title, expiresAt: values.expiresAt.toISOString() };
  });
  const html = await renderSignCodeEmail({ code: pending.code, title: pending.title, expiresInMinutes: CODE_MINUTES });
  try {
    await sendEmailNow(pending.to, `Código para assinar: ${pending.title}`.slice(0, 200), html);
  } catch (err) {
    console.warn(`[contracts] sign code email failed: ${(err as Error).message}`);
    throw contractError('EMAIL_UNAVAILABLE', 503);
  }
  return { email: maskEmail(pending.to), expiresAt: pending.expiresAt };
}

export function declineContract(token: string, input: DeclineBody, viewerProfileId: string | null) {
  return withToken(token, (state, signer) => {
    assertSignable(state, signer, viewerProfileId, input.hash);
    state.status = 'declined';
    state.data.declineReason = input.reason || null;
    log(state.data, 'declined', state.data.declineReason ?? undefined);
    return toPublic(state, signer);
  });
}

/** Contracts waiting for the caller's signature: sent, not expired, their party not signed yet. */
export async function contractsToSign(profileId: string): Promise<ContractToSign[]> {
  const rows = await db
    .select({ token: contractSigners.token, partyId: contractSigners.partyId, row: contracts, title: documents.title })
    .from(contractSigners)
    .innerJoin(contracts, eq(contracts.id, contractSigners.contractId))
    .innerJoin(documents, and(eq(documents.id, contracts.documentId), isNull(documents.deletedAt)))
    .where(and(eq(contractSigners.profileId, profileId), eq(contracts.status, 'sent')))
    .orderBy(desc(contracts.updatedAt));
  return rows.flatMap(({ token, partyId, row }) => {
    const data = dataOf(row);
    const snapshot = data.snapshot;
    if (!token || !snapshot || !(snapshot.signers ?? []).includes(partyId)) return [];
    if (isExpired(row.status, snapshot.fields) || signedBy(data).has(partyId)) return [];
    const party = snapshot.fields.parties.find((p) => p.id === partyId);
    return [{ token, title: snapshot.title, partyId, role: party?.role ?? 'client', sentAt: snapshot.sentAt, author: snapshot.author }];
  });
}

const MAX_STAMP_TRIES = 5;

/**
 * Asks the TSA to stamp a seal's record, after the seal's transaction. A TSA
 * that fails does not hold the seal back: the next read of the seal tries
 * again, up to MAX_STAMP_TRIES.
 */
export async function stampSeal(code: string): Promise<Timestamp | null> {
  const [seal] = await db.select().from(contractSeals).where(eq(contractSeals.code, code)).limit(1);
  if (!seal || seal.timestamp || seal.timestampTries >= MAX_STAMP_TRIES) return (seal?.timestamp as Timestamp | null) ?? null;
  let result: Timestamp | null;
  try {
    result = await stamp(canonicalJson(seal.record));
    if (!result) return null;
  } catch (err) {
    console.warn(`[contracts] timestamp for ${code} failed: ${(err as Error).message}`);
    result = null;
  }
  await db
    .update(contractSeals)
    .set(result ? { timestamp: result } : { timestampTries: sql`${contractSeals.timestampTries} + 1` })
    .where(and(eq(contractSeals.code, code), isNull(contractSeals.timestamp)));
  return result;
}

function stampLater(code: string | undefined) {
  if (code) void stampSeal(code).catch(() => {});
}

/** A seal by its code, checked against the platform's keys. */
export async function getSeal(code: string): Promise<PublicSeal> {
  const [seal] = await db.select().from(contractSeals).where(eq(contractSeals.code, code.trim().toUpperCase())).limit(1);
  if (!seal) throw new NotFoundError('Seal not found');
  const record = seal.record as SealRecord;
  if (!seal.timestamp) stampLater(seal.code);
  return {
    record,
    keyId: seal.keyId,
    signature: seal.signature,
    valid: verifySeal(record, seal.keyId, seal.signature),
    timestamp: (seal.timestamp as Timestamp | null) ?? null,
  };
}
