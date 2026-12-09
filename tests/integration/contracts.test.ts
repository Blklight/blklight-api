import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/** Contracts through the HTTP routes, against the dev database. */
vi.mock('../../src/config/env', async () => {
  const { config: loadEnv } = await import('dotenv');
  loadEnv({ path: '.env.development', override: true });
  process.env.NODE_ENV = 'development';
  const actual = await vi.importActual<typeof import('../../src/config/env')>('../../src/config/env');
  return {
    ...actual,
    env: { ...actual.env, FEATURE_EMAIL: false, FEATURE_OAUTH: false, FEATURE_MEMORY: false, LOG_LEVEL: 'silent', CONTRACT_TSA_URL: '' },
  };
});

// Mutable so a test can turn email on; the sender is a spy that keeps the codes.
vi.mock('../../src/config/features', async () => {
  const actual = await vi.importActual<typeof import('../../src/config/features')>('../../src/config/features');
  return { ...actual, features: { ...actual.features, email: false } };
});
const sentEmails: { to: string; html: string }[] = [];
vi.mock('../../src/features/email/email.service', async () => {
  const actual = await vi.importActual<typeof import('../../src/features/email/email.service')>('../../src/features/email/email.service');
  return { ...actual, sendEmailNow: vi.fn(async (to: string, _subject: string, html: string) => void sentEmails.push({ to, html })) };
});

import postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import type { FastifyInstance } from 'fastify';
import { db } from '../../src/db/index';
import { env } from '../../src/config/env';
import { features } from '../../src/config/features';
import { stampSeal } from '../../src/features/contracts/contracts.service';
import { buildApp } from '../../src/app';
import { createUser } from '../../src/features/auth/auth.service';
import { profiles } from '../../src/features/profiles/profiles.schema';
import { documentTypes } from '../../src/features/documents/documents.schema';
import { platformApps, userApps } from '../../src/features/platform-apps/platform-apps.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `ctr-${RUN_ID}-`;

let app: FastifyInstance;

interface Account {
  userId: string;
  profileId: string;
  token: string;
  username: string;
}

async function createAccount(label: string): Promise<Account> {
  const username = `${PREFIX}${label}`.replace(/[^a-z0-9_]/g, '_').slice(0, 60);
  const { user } = await createUser(`${PREFIX}${label}@example.test`, username, 'Password123!');
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, user.id)).limit(1);
  const token = app.jwt.sign({ userId: user.id, email: user.email, role: user.role }, { expiresIn: env.JWT_ACCESS_EXPIRES_IN });
  return { userId: user.id, profileId: profile!.id, token, username: profile!.username };
}

async function call(account: Account | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: account ? { authorization: `Bearer ${account.token}` } : {},
    payload: payload as never,
  });
  const body = res.json() as { data: any; error: { code: string } | null };
  return { status: res.statusCode, data: body.data, code: body.error?.code };
}


const CPF = '529.982.247-25';
const client = { role: 'client', name: 'Maria Cliente', taxId: CPF, email: 'maria@example.test', address: '' };
const fields = (patch: Record<string, unknown> = {}) => ({
  parties: [{ role: 'contractor', name: 'Alice', taxId: '', email: '', address: '' }, client],
  amountCents: 150000,
  currency: 'BRL',
  paymentTerms: '50% na assinatura',
  startsAt: '2027-01-01',
  endsAt: '2027-06-30',
  signBy: null,
  ...patch,
});

let alice: Account;
let carol: Account;
let dave: Account;

async function newContract(account: Account, text = 'Cláusula 1') {
  const doc = await call(account, 'POST', '/api/v1/documents', {
    title: `${PREFIX}contrato`,
    type: 'contract',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  });
  expect(doc.status).toBe(201);
  return doc.data.id as string;
}

/** The client's own signing link (the only signer when the text has no platform areas). */
const signerToken = (sent: { signers: { token: string }[] }) => sent.signers[0]!.token;

async function sentContract(account: Account, patch: Record<string, unknown> = {}) {
  const id = await newContract(account);
  expect((await call(account, 'PUT', `/api/v1/contracts/${id}`, fields(patch))).status).toBe(200);
  const sent = await call(account, 'POST', `/api/v1/contracts/${id}/send`);
  expect(sent.status).toBe(200);
  return sent.data;
}

beforeAll(async () => {
  expect(SQL_URL).not.toBe('');
  app = await buildApp();
  await app.ready();
  const [contractType] = await db.select().from(documentTypes).where(eq(documentTypes.name, 'contract')).limit(1);
  if (!contractType) await db.insert(documentTypes).values({ id: createId(), name: 'contract' });
  alice = await createAccount('alice');
  carol = await createAccount('carol');
  dave = await createAccount('dave');
  const [invoicesApp] = await db.select().from(platformApps).where(eq(platformApps.slug, 'invoices')).limit(1);
  await db.insert(userApps).values({ id: createId(), profileId: alice.profileId, appId: invoicesApp!.id });
  const [contractsApp] = await db.select().from(platformApps).where(eq(platformApps.slug, 'contracts')).limit(1);
  for (const a of [alice, carol]) await db.insert(userApps).values({ id: createId(), profileId: a.profileId, appId: contractsApp!.id });
});

function pdfUpload(account: Account, documentId: string, body: string) {
  const boundary = '----ctr';
  const payload = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="assinado.pdf"\r\nContent-Type: application/pdf\r\n\r\n${body}\r\n--${boundary}--\r\n`
  );
  return app.inject({
    method: 'POST',
    url: `/api/v1/contracts/${documentId}/external`,
    headers: { authorization: `Bearer ${account.token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  });
}

/** A sent quote linking `contractId`, for the invoice integration. */
async function quoteWithContract(contractId: string) {
  const client = await call(alice, 'POST', '/api/v1/invoices/clients?owner=me', { name: 'Acme', email: '', taxId: '', address: '', notes: '' });
  const q = (await call(alice, 'POST', '/api/v1/invoices', { owner: 'me', kind: 'quote', projectName: 'Site' })).data;
  const item = { id: 'i1', type: 'fixed', name: 'Site', hours: 0, complexity: 'medium', quantity: 1, unitPriceCents: 10000 };
  const { id: _id, owner: _o, kind: _k, status: _s, number: _n, publicToken: _p, createdAt: _c, updatedAt: _u, ...rest } = q;
  const draft = {
    clientId: client.data.id, projectName: 'Site', description: rest.description, contingencyPct: 0, discountType: rest.discountType,
    discountValue: 0, taxLabel: '', taxPct: 0, taxMode: rest.taxMode, hoursPerDay: rest.hoursPerDay, currency: 'BRL',
    issueDate: rest.issueDate, dueDate: null, validUntil: null, terms: '', notes: '', items: [item],
    contractDocumentId: contractId, contractTitle: null,
  };
  expect((await call(alice, 'PUT', `/api/v1/invoices/${q.id}`, draft)).status).toBe(200);
  return (await call(alice, 'POST', `/api/v1/invoices/${q.id}/send`)).data;
}

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await app.close();
  await sql.end();
});

describe('contracts API', () => {
  it('gates authoring behind the app, but never signing', async () => {
    const list = await call(dave, 'GET', '/api/v1/contracts');
    expect(list.status).toBe(403);
    expect(list.code).toBe('APP_NOT_ACTIVE');
    const doc = await call(dave, 'POST', '/api/v1/documents', { title: 'Sem app', type: 'contract' });
    expect(doc.status).toBe(403);
    expect((await call(dave, 'GET', '/api/v1/contracts/to-sign')).status).toBe(200);
  });

  it('stays out of the publisher: never published, left out of the list on request', async () => {
    const id = await newContract(alice);
    const pub = await call(alice, 'PATCH', `/api/v1/documents/${id}/publish`);
    expect(pub.status).toBe(400);
    const all = await call(alice, 'GET', '/api/v1/documents/me?limit=100');
    expect(all.data.some((d: { id: string }) => d.id === id)).toBe(true);
    const publisher = await call(alice, 'GET', '/api/v1/documents/me?limit=100&excludeType=contract');
    expect(publisher.data.some((d: { typeName: string }) => d.typeName === 'contract')).toBe(false);
  });

  it('needs a session and hides other authors (404)', async () => {
    const id = await newContract(alice);
    expect((await call(null, 'GET', '/api/v1/contracts')).status).toBe(401);
    expect((await call(carol, 'GET', `/api/v1/contracts/${id}`)).status).toBe(404);
    expect((await call(carol, 'PUT', `/api/v1/contracts/${id}`, fields())).status).toBe(404);

    const draft = await call(alice, 'GET', `/api/v1/contracts/${id}`);
    expect(draft.data).toMatchObject({ documentId: id, status: 'draft', version: 0, publicToken: null });
    const list = await call(alice, 'GET', '/api/v1/contracts');
    expect(list.data.map((c: { documentId: string }) => c.documentId)).toContain(id);
  });

  it('validates fields and requires a client party to send', async () => {
    const id = await newContract(alice);
    expect((await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({ startsAt: '2027-02-01', endsAt: '2027-01-01' }))).status).toBe(400);
    await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({ parties: [] }));
    expect((await call(alice, 'POST', `/api/v1/contracts/${id}/send`)).code).toBe('MISSING_CLIENT_PARTY');
  });

  it('freezes a version, flags later edits and versions on resend', async () => {
    const sent = await sentContract(alice);
    expect(sent).toMatchObject({ status: 'sent', version: 1, outdated: false });
    expect(sent.snapshot.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(sent.publicToken).toMatch(/^[\w-]{32}$/);

    await call(alice, 'PATCH', `/api/v1/documents/${sent.documentId}`, { title: `${PREFIX}contrato v2` });
    const edited = await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`);
    expect(edited.data.outdated).toBe(true);

    const pub = await call(null, 'GET', `/api/v1/public/contracts/${sent.publicToken}`);
    expect(pub.data.snapshot.title).toBe(`${PREFIX}contrato`);
    expect(pub.data.snapshot.author.username).toContain('alice');
    expect(pub.data).not.toHaveProperty('events');

    const resent = await call(alice, 'POST', `/api/v1/contracts/${sent.documentId}/send`);
    expect(resent.data).toMatchObject({ version: 2, outdated: false, publicToken: sent.publicToken });
    expect(resent.data.snapshot.title).toBe(`${PREFIX}contrato v2`);
  });

  it('signs with name, CPF, IP, browser and hash; records the first outside view', async () => {
    const sent = await sentContract(alice);
    const token = signerToken(sent);
    await app.inject({ method: 'POST', url: `/api/v1/public/contracts/${token}/seen`, headers: { authorization: `Bearer ${alice.token}` } });
    const pub = (await call(null, 'GET', `/api/v1/public/contracts/${token}`)).data;
    expect((await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`)).data.viewedAt).toBeNull();
    expect((await app.inject({ method: 'POST', url: `/api/v1/public/contracts/${token}/seen` })).statusCode).toBe(204);
    expect((await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`)).data.viewedAt).not.toBeNull();

    const base = { name: 'Maria Cliente', taxId: CPF, accept: true, hash: pub.snapshot.hash };
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, taxId: '1' })).status).toBe(400);
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, taxId: '111.111.111-11' })).code).toBe('TAX_ID_MISMATCH');
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, taxId: '11.222.333/0001-81' })).code).toBe('TAX_ID_MISMATCH');
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, accept: false })).status).toBe(400);
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, hash: 'a'.repeat(64) })).code).toBe('STALE_COPY');

    const signed = await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, base);
    expect(signed.data.status).toBe('signed');
    expect(signed.data.signature).toMatchObject({ name: 'Maria Cliente', taxId: '52998224725', idType: 'cpf', hash: pub.snapshot.hash, version: 1 });
    expect(signed.data.signature).not.toHaveProperty('ip');
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, base)).code).toBe('INVALID_TRANSITION');

    const own = (await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`)).data;
    expect(own.signatures[0].ip).toBeTruthy();
    expect(own.events.map((e: { type: string }) => e.type)).toEqual(['sent', 'viewed', 'signed', 'sealed']);
  });

  it('takes any document type; checks digits only for CPF and CNPJ', async () => {
    const id = await newContract(alice);
    const withClient = (patch: Record<string, unknown>) => fields({ parties: [{ ...client, ...patch }] });
    expect((await call(alice, 'PUT', `/api/v1/contracts/${id}`, withClient({ idType: 'cpf', taxId: '111.111.111-11' }))).status).toBe(400);
    expect((await call(alice, 'PUT', `/api/v1/contracts/${id}`, withClient({ idType: 'cnpj', taxId: CPF }))).status).toBe(400);

    const sent = await sentContract(alice, { parties: [{ ...client, idType: 'passport', taxId: 'AB 123456' }] });
    const pub = (await call(null, 'GET', `/api/v1/public/contracts/${signerToken(sent)}`)).data;
    const base = { name: 'Maria Cliente', accept: true, hash: pub.snapshot.hash };
    // Own address: signing is rate limited per IP, and the other tests sign from the default one.
    const sign = async (taxId: string) =>
      (await app.inject({ method: 'POST', url: `/api/v1/public/contracts/${signerToken(sent)}/sign`, payload: { ...base, taxId }, remoteAddress: '10.0.0.7' })).json();
    expect((await sign('AB 999999')).error.code).toBe('TAX_ID_MISMATCH');
    expect((await sign('ab-123456')).data.signature).toMatchObject({ taxId: 'AB123456', idType: 'passport' });
  });

  it('signs party by party; an account-bound party signs only logged in as that account', async () => {
    const id = await newContract(alice);
    const saved = await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({
      parties: [{ role: 'contractor', name: 'Alice', taxId: '', email: '', address: '', username: `@${alice.username}` }, client],
    }));
    const [contractor, client_] = saved.data.fields.parties;
    expect(contractor.id).toBeTruthy();
    // Ids made by the client are kept; a repeated id is refused.
    const ownId = '0b4c2a1e-1111-4222-8333-944455556666';
    const kept = await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({ parties: [{ ...client, id: ownId }] }));
    expect(kept.data.fields.parties[0].id).toBe(ownId);
    expect((await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({ parties: [{ ...client, id: ownId }, { ...client, id: ownId }] }))).status).toBe(400);
    await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({
      parties: [{ role: 'contractor', name: 'Alice', taxId: '', email: '', address: '', username: `@${alice.username}`, id: contractor.id }, { ...client, id: client_.id }],
    }));
    expect(contractor.username).toBe(alice.username);
    await call(alice, 'PATCH', `/api/v1/documents/${id}`, {
      content: { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Cláusula' }] },
        { type: 'signatureArea', attrs: { mode: 'platform', party: contractor.id } },
        { type: 'signatureArea', attrs: { mode: 'platform', party: 1 } },
        { type: 'signatureArea', attrs: { mode: 'external', party: null } },
      ] },
    });
    const sent = (await call(alice, 'POST', `/api/v1/contracts/${id}/send`)).data;
    expect(sent.snapshot.signers).toEqual([contractor.id, client_.id]);
    expect(sent.progress).toEqual({ signed: 0, total: 2 });
    const tokenOf = (partyId: string) => sent.signers.find((s: { partyId: string }) => s.partyId === partyId).token as string;
    expect(sent.signers.find((s: { partyId: string }) => s.partyId === contractor.id).username).toBe(alice.username);

    // View-only link: reads, cannot sign.
    const view = (await call(null, 'GET', `/api/v1/public/contracts/${sent.publicToken}`)).data;
    expect(view.me).toBeNull();
    const hash = view.snapshot.hash;
    const sign = (account: Account | null, token: string, taxId: string, ip: string) =>
      app.inject({
        method: 'POST', url: `/api/v1/public/contracts/${token}/sign`, remoteAddress: ip,
        headers: account ? { authorization: `Bearer ${account.token}` } : {},
        payload: { name: 'Quem Assina', taxId, accept: true, hash },
      }).then((r) => r.json());
    expect((await sign(null, sent.publicToken, CPF, '10.0.1.1')).error.code).toBe('NOT_A_SIGNER');

    expect((await call(alice, 'GET', '/api/v1/contracts/to-sign')).data.map((c: { partyId: string }) => c.partyId)).toContain(contractor.id);
    const afterClient = await sign(null, tokenOf(client_.id), CPF, '10.0.1.2');
    expect(afterClient.data.status).toBe('sent');
    expect(afterClient.data.signatures).toEqual([
      { partyId: contractor.id, signature: null },
      { partyId: client_.id, signature: expect.objectContaining({ name: 'Quem Assina', partyId: client_.id }) },
    ]);

    expect((await sign(null, tokenOf(contractor.id), '123', '10.0.1.3')).error.code).toBe('SIGNER_LOGIN_REQUIRED');
    expect((await sign(carol, tokenOf(contractor.id), '123', '10.0.1.3')).error.code).toBe('SIGNER_LOGIN_REQUIRED');
    const done = await sign(alice, tokenOf(contractor.id), '123', '10.0.1.3');
    expect(done.data.status).toBe('signed');

    // Sealed once everyone signed: the record verifies, documents masked, and tampering breaks it.
    const code = done.data.seal.code as string;
    const seal = (await call(null, 'GET', `/api/v1/public/seals/${code.toLowerCase()}`)).data;
    expect(seal.valid).toBe(true);
    expect(seal.record).toMatchObject({ code, kind: 'platform', contract: { hash, version: 1 } });
    expect(seal.record.signers.map((x: { document: string }) => x.document)).toEqual(['123', '•••.•••.•47-25']);
    await sql`UPDATE contract_seals SET record = jsonb_set(record, '{author}', '"Mallory"') WHERE code = ${code}`;
    expect((await call(null, 'GET', `/api/v1/public/seals/${code}`)).data.valid).toBe(false);
    expect((await call(null, 'GET', '/api/v1/public/seals/BLK-NONE-NONE-NONE')).status).toBe(404);
    expect((await call(alice, 'GET', `/api/v1/contracts/${id}`)).data.progress).toEqual({ signed: 2, total: 2 });
    expect((await call(alice, 'GET', '/api/v1/contracts/to-sign')).data.map((c: { partyId: string }) => c.partyId)).not.toContain(contractor.id);
  });

  it('rejects an unknown account for a party on send', async () => {
    const sent = await call(alice, 'PUT', `/api/v1/contracts/${await newContract(alice)}`, fields({ parties: [{ ...client, username: `${PREFIX}nobody` }] }));
    expect((await call(alice, 'POST', `/api/v1/contracts/${sent.data.documentId}/send`)).code).toBe('SIGNER_NOT_FOUND');
  });

  it('blocks expired links, declines with a reason and revokes', async () => {
    const expired = await sentContract(alice, { signBy: '2000-01-01' });
    expect(expired.expired).toBe(true);
    expect((await call(null, 'POST', `/api/v1/public/contracts/${signerToken(expired)}/sign`, {
      name: 'Maria Cliente', taxId: CPF, accept: true, hash: expired.snapshot.hash,
    })).code).toBe('EXPIRED');

    const sent = await sentContract(alice);
    const declined = await call(null, 'POST', `/api/v1/public/contracts/${signerToken(sent)}/decline`, { hash: sent.snapshot.hash, reason: 'Prazo curto' });
    expect(declined.data.status).toBe('declined');

    const revoked = await call(alice, 'POST', `/api/v1/contracts/${sent.documentId}/link`, { action: 'revoke' });
    expect(revoked.data.publicToken).toBeNull();
    expect((await call(null, 'GET', `/api/v1/public/contracts/${sent.publicToken}`)).status).toBe(404);
    expect((await call(null, 'GET', `/api/v1/public/contracts/${signerToken(sent)}`)).status).toBe(404);
  });

  it('attaches a PDF signed outside, privately, and marks the contract signed', async () => {
    const sent = await sentContract(alice);
    expect((await pdfUpload(alice, sent.documentId, 'not a pdf')).json().error.code).toBe('NOT_A_PDF');
    expect((await pdfUpload(carol, sent.documentId, '%PDF-1.7')).statusCode).toBe(404);

    const res = await pdfUpload(alice, sent.documentId, '%PDF-1.7 /ByteRange [0 1 2 3] %%EOF');
    expect(res.statusCode).toBe(201);
    const after = res.json().data;
    expect(after.status).toBe('signed');
    expect(after.external[0]).toMatchObject({ version: 1, hash: sent.snapshot.hash, digitallySigned: true, fileName: 'assinado.pdf' });
    const seal = (await call(null, 'GET', `/api/v1/public/seals/${after.seals[0].code}`)).data;
    expect(seal).toMatchObject({ valid: true, record: { kind: 'external', external: { fileName: 'assinado.pdf', digitallySigned: true } } });
    expect(seal.record.external.sha256).toBe(createHash('sha256').update('%PDF-1.7 /ByteRange [0 1 2 3] %%EOF').digest('hex'));

    const url = `/api/v1/contracts/${sent.documentId}/external/${after.external[0].fileId}`;
    const download = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${alice.token}` } });
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.body).toContain('/ByteRange');
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${carol.token}` } })).statusCode).toBe(404);
  });

  it('lets a quote skip "Li e aceito" only when its contract copy is the signed one', async () => {
    const sent = await sentContract(alice);
    const pub = (await call(null, 'GET', `/api/v1/public/contracts/${signerToken(sent)}`)).data;
    await call(null, 'POST', `/api/v1/public/contracts/${signerToken(sent)}/sign`, { name: 'Maria Cliente', taxId: CPF, accept: true, hash: pub.snapshot.hash });

    const quote = await quoteWithContract(sent.documentId);
    expect(quote.contractSnapshot.signature).toMatchObject({ name: 'Maria Cliente', via: 'link', version: 1 });
    // The quote's copy carries the look and fields, so it reads like the contract link.
    expect(quote.contractSnapshot.author.username).toBe(alice.username);
    expect(quote.contractSnapshot.fields.parties.map((p: { role: string }) => p.role)).toEqual(['contractor', 'client']);
    expect(quote.contractSnapshot.fields.parties[1].id).toBeTruthy();
    const approved = await call(null, 'POST', `/api/v1/public/invoices/${quote.publicToken}/decision`, { decision: 'approve', name: 'Maria', acceptContract: false });
    expect(approved.data.status).toBe('approved');

    await call(alice, 'PATCH', `/api/v1/documents/${sent.documentId}`, { title: `${PREFIX}contrato editado` });
    const stale = await quoteWithContract(sent.documentId);
    expect(stale.contractSnapshot.signature).toBeNull();
    expect((await call(null, 'POST', `/api/v1/public/invoices/${stale.publicToken}/decision`, { decision: 'approve', name: 'Maria', acceptContract: false })).code)
      .toBe('CONTRACT_NOT_ACCEPTED');
  });

  it('asks a party for a code by email when set, and only while email is on', async () => {
    const withCode = { ...client, emailCode: true };
    const id = await newContract(alice);
    expect((await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({ parties: [{ ...withCode, email: '' }] }))).status).toBe(400);
    expect((await call(alice, 'PUT', `/api/v1/contracts/${id}`, fields({ parties: [withCode] }))).data.emailCodeAvailable).toBe(false);
    expect((await call(alice, 'POST', `/api/v1/contracts/${id}/send`)).code).toBe('EMAIL_UNAVAILABLE');

    (features as { email: boolean }).email = true;
    try {
      const sent = (await call(alice, 'POST', `/api/v1/contracts/${id}/send`)).data;
      const token = signerToken(sent);
      const pub = (await call(null, 'GET', `/api/v1/public/contracts/${token}`)).data;
      expect(pub.me.email).toBe('ma•••@example.test');
      const hash = pub.snapshot.hash;
      const sign = (code?: string) =>
        app.inject({ method: 'POST', url: `/api/v1/public/contracts/${token}/sign`, remoteAddress: '10.0.2.1', payload: { name: 'Maria Cliente', taxId: CPF, accept: true, hash, code } })
          .then((r) => r.json());
      const ask = () => app.inject({ method: 'POST', url: `/api/v1/public/contracts/${token}/code`, remoteAddress: '10.0.2.2', payload: { hash } }).then((r) => r.json());

      expect((await sign()).error.code).toBe('EMAIL_CODE_REQUIRED');
      expect((await sign('123456')).error.code).toBe('EMAIL_CODE_EXPIRED');
      expect((await ask()).data).toMatchObject({ email: 'ma•••@example.test' });
      expect((await ask()).error.code).toBe('EMAIL_CODE_TOO_SOON');
      const mail = sentEmails.at(-1)!;
      expect(mail.to).toBe('maria@example.test');
      const code = /contrato: (\d{6})/.exec(mail.html)![1]!;
      const wrong = code === '000000' ? '111111' : '000000';

      // Wrong guesses count even though signing rolls back; the fifth burns the code.
      for (let i = 0; i < 4; i++) expect((await sign(wrong)).error.code).toBe('EMAIL_CODE_INVALID');
      const done = await sign(code);
      expect(done.data.status).toBe('signed');
      const seal = (await call(null, 'GET', `/api/v1/public/seals/${done.data.seal.code}`)).data;
      expect(seal.record.signers[0].emailVerified).toBe('ma•••@example.test');
      expect(seal.valid).toBe(true);
      expect(seal.timestamp).toBeNull();
    } finally {
      (features as { email: boolean }).email = false;
    }
  });

  it('keeps a seal when the TSA fails and stops retrying after five tries', async () => {
    const sent = await sentContract(alice);
    const pub = (await call(null, 'GET', `/api/v1/public/contracts/${signerToken(sent)}`)).data;
    const done = (await call(null, 'POST', `/api/v1/public/contracts/${signerToken(sent)}/sign`, { name: 'Maria Cliente', taxId: CPF, accept: true, hash: pub.snapshot.hash })).data;
    const code = done.seal.code as string;
    const tries = async () => (await sql`SELECT timestamp_tries FROM contract_seals WHERE code = ${code}`)[0]!.timestamp_tries as number;
    expect(await stampSeal(code)).toBeNull();
    expect(await tries()).toBe(0);

    (env as { CONTRACT_TSA_URL: string }).CONTRACT_TSA_URL = 'http://tsa.invalid/tsr';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      for (let i = 0; i < 6; i++) expect(await stampSeal(code)).toBeNull();
      expect(await tries()).toBe(5);
      expect(fetchSpy).toHaveBeenCalledTimes(5);
    } finally {
      fetchSpy.mockRestore();
      (env as { CONTRACT_TSA_URL: string }).CONTRACT_TSA_URL = '';
    }
    expect((await call(null, 'GET', `/api/v1/public/seals/${code}`)).data).toMatchObject({ valid: true, timestamp: null });
  });
});
