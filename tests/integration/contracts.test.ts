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
    env: { ...actual.env, FEATURE_EMAIL: false, FEATURE_OAUTH: false, FEATURE_MEMORY: false, LOG_LEVEL: 'silent' },
  };
});

import postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import type { FastifyInstance } from 'fastify';
import { db } from '../../src/db/index';
import { env } from '../../src/config/env';
import { buildApp } from '../../src/app';
import { createUser } from '../../src/features/auth/auth.service';
import { profiles } from '../../src/features/profiles/profiles.schema';
import { documentTypes } from '../../src/features/documents/documents.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `ctr-${RUN_ID}-`;

let app: FastifyInstance;

interface Account {
  userId: string;
  profileId: string;
  token: string;
}

async function createAccount(label: string): Promise<Account> {
  const username = `${PREFIX}${label}`.replace(/[^a-z0-9_]/g, '_').slice(0, 60);
  const { user } = await createUser(`${PREFIX}${label}@example.test`, username, 'Password123!');
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, user.id)).limit(1);
  const token = app.jwt.sign({ userId: user.id, email: user.email, role: user.role }, { expiresIn: env.JWT_ACCESS_EXPIRES_IN });
  return { userId: user.id, profileId: profile!.id, token };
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

async function newContract(account: Account, text = 'Cláusula 1') {
  const doc = await call(account, 'POST', '/api/v1/documents', {
    title: `${PREFIX}contrato`,
    type: 'contract',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  });
  expect(doc.status).toBe(201);
  return doc.data.id as string;
}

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
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await app.close();
  await sql.end();
});

describe('contracts API', () => {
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
    expect(pub.data).not.toHaveProperty('events');

    const resent = await call(alice, 'POST', `/api/v1/contracts/${sent.documentId}/send`);
    expect(resent.data).toMatchObject({ version: 2, outdated: false, publicToken: sent.publicToken });
    expect(resent.data.snapshot.title).toBe(`${PREFIX}contrato v2`);
  });

  it('signs with name, CPF, IP, browser and hash; records the first outside view', async () => {
    const sent = await sentContract(alice);
    const token = sent.publicToken;
    await call(alice, 'GET', `/api/v1/public/contracts/${token}`);
    expect((await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`)).data.viewedAt).toBeNull();
    const pub = (await call(null, 'GET', `/api/v1/public/contracts/${token}`)).data;
    expect((await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`)).data.viewedAt).not.toBeNull();

    const base = { name: 'Maria Cliente', taxId: CPF, accept: true, hash: pub.snapshot.hash };
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, taxId: '111.111.111-11' })).status).toBe(400);
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, taxId: '11.222.333/0001-81' })).code).toBe('TAX_ID_MISMATCH');
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, accept: false })).status).toBe(400);
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, { ...base, hash: 'a'.repeat(64) })).code).toBe('STALE_COPY');

    const signed = await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, base);
    expect(signed.data.status).toBe('signed');
    expect(signed.data.signature).toMatchObject({ name: 'Maria Cliente', taxId: '52998224725', hash: pub.snapshot.hash, version: 1 });
    expect(signed.data.signature).not.toHaveProperty('ip');
    expect((await call(null, 'POST', `/api/v1/public/contracts/${token}/sign`, base)).code).toBe('INVALID_TRANSITION');

    const own = (await call(alice, 'GET', `/api/v1/contracts/${sent.documentId}`)).data;
    expect(own.signatures[0].ip).toBeTruthy();
    expect(own.events.map((e: { type: string }) => e.type)).toEqual(['sent', 'viewed', 'signed']);
  });

  it('blocks expired links, declines with a reason and revokes', async () => {
    const expired = await sentContract(alice, { signBy: '2000-01-01' });
    expect(expired.expired).toBe(true);
    expect((await call(null, 'POST', `/api/v1/public/contracts/${expired.publicToken}/sign`, {
      name: 'Maria Cliente', taxId: CPF, accept: true, hash: expired.snapshot.hash,
    })).code).toBe('EXPIRED');

    const sent = await sentContract(alice);
    const declined = await call(null, 'POST', `/api/v1/public/contracts/${sent.publicToken}/decline`, { hash: sent.snapshot.hash, reason: 'Prazo curto' });
    expect(declined.data.status).toBe('declined');

    const revoked = await call(alice, 'POST', `/api/v1/contracts/${sent.documentId}/link`, { action: 'revoke' });
    expect(revoked.data.publicToken).toBeNull();
    expect((await call(null, 'GET', `/api/v1/public/contracts/${sent.publicToken}`)).status).toBe(404);
  });
});
