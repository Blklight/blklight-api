import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/** Quotes and invoices through the HTTP routes, against the dev database. */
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
import { createOrganization, inviteMember, decideMembership } from '../../src/features/organizations/organizations.service';
import { platformApps, userApps } from '../../src/features/platform-apps/platform-apps.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `inv-${RUN_ID}-`;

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

const item = { id: 'i1', type: 'hourly', name: 'Backend', hours: 8, complexity: 'medium', quantity: 0, unitPriceCents: 5000 };

/** Draft body from a fetched invoice: only the editable fields. */
const draftOf = (inv: any, patch: Record<string, unknown> = {}) => ({
  clientId: inv.clientId,
  projectName: inv.projectName || 'Site',
  description: inv.description,
  contingencyPct: inv.contingencyPct,
  discountType: inv.discountType,
  discountValue: inv.discountValue,
  taxLabel: inv.taxLabel,
  taxPct: inv.taxPct,
  taxMode: inv.taxMode,
  hoursPerDay: inv.hoursPerDay,
  currency: inv.currency,
  issueDate: inv.issueDate,
  dueDate: inv.dueDate,
  validUntil: inv.validUntil,
  terms: inv.terms,
  notes: inv.notes,
  items: inv.items,
  contractDocumentId: inv.contractDocumentId,
  contractTitle: inv.contractTitle,
  ...patch,
});

/** A sent quote of R$576 (8h medium × R$50 = 480, +20% contingency) for `owner`. */
async function sentQuote(account: Account, owner = 'me', patch: Record<string, unknown> = {}) {
  const client = await call(account, 'POST', `/api/v1/invoices/clients?owner=${owner}`, {
    name: 'Acme', email: '', taxId: '', address: '', notes: '',
  });
  const created = await call(account, 'POST', '/api/v1/invoices', { owner, kind: 'quote', projectName: 'Site' });
  const saved = await call(account, 'PUT', `/api/v1/invoices/${created.data.id}`, draftOf(created.data, {
    clientId: client.data.id, items: [item], notes: 'internal', ...patch,
  }));
  expect(saved.status).toBe(200);
  const sent = await call(account, 'POST', `/api/v1/invoices/${created.data.id}/send`);
  expect(sent.status).toBe(200);
  return sent.data;
}

let alice: Account;
let bob: Account;
let carol: Account;
let dave: Account;

/** Same effect as an accepted beta invite + activation, without the admin routes. */
async function activateInvoices(account: Account) {
  const [app] = await db.select().from(platformApps).where(eq(platformApps.slug, 'invoices')).limit(1);
  await db.insert(userApps).values({ id: createId(), profileId: account.profileId, appId: app!.id });
}
let orgId = '';

beforeAll(async () => {
  expect(SQL_URL).not.toBe('');
  app = await buildApp();
  await app.ready();
  const [contractType] = await db.select().from(documentTypes).where(eq(documentTypes.name, 'contract')).limit(1);
  if (!contractType) await db.insert(documentTypes).values({ id: createId(), name: 'contract' });

  alice = await createAccount('alice');
  bob = await createAccount('bob');
  carol = await createAccount('carol');
  dave = await createAccount('dave');
  for (const a of [alice, bob, carol]) await activateInvoices(a);
  // Quotes may attach a contract, which Alice writes in the contracts app.
  const [contractsApp] = await db.select().from(platformApps).where(eq(platformApps.slug, 'contracts')).limit(1);
  await db.insert(userApps).values({ id: createId(), profileId: alice.profileId, appId: contractsApp!.id });
  // Alice owns the organization; Bob is an accepted member; Carol is outside.
  const org = await createOrganization(alice.profileId, { name: `${PREFIX}org`, orgname: `i${RUN_ID}`.slice(0, 30), isPrivate: true });
  orgId = org.id;
  await inviteMember(org.id, alice.profileId, bob.profileId);
  await decideMembership(org.id, bob.profileId, 'accepted');
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await app.close();
  await sql.end();
});

describe('invoices API', () => {
  it('requires the app to be active, but never for the public link', async () => {
    const res = await call(dave, 'GET', '/api/v1/invoices?owner=me');
    expect(res.status).toBe(403);
    expect(res.code).toBe('APP_NOT_ACTIVE');
  });

  it('requires a session for private routes', async () => {
    expect((await call(null, 'GET', '/api/v1/invoices?owner=me')).status).toBe(401);
    expect((await call(alice, 'GET', '/api/v1/invoices/rates?base=XYZ')).status).toBe(400);
  });

  it('numbers per owner and hides other owners (404, not 403)', async () => {
    const a = await call(alice, 'POST', '/api/v1/invoices', { owner: 'me', kind: 'quote' });
    const b = await call(alice, 'POST', '/api/v1/invoices', { owner: `org:${orgId}`, kind: 'quote' });
    expect(a.data.number).toBe(1);
    expect(b.data.number).toBe(1);
    expect(b.data.owner).toBe(`org:${orgId}`);

    expect((await call(carol, 'GET', `/api/v1/invoices/${a.data.id}`)).status).toBe(404);
    expect((await call(carol, 'GET', `/api/v1/invoices?owner=org:${orgId}`)).status).toBe(404);
    expect((await call(bob, 'GET', `/api/v1/invoices/${b.data.id}`)).status).toBe(200);
    expect((await call(bob, 'GET', `/api/v1/invoices/${a.data.id}`)).status).toBe(404);
  });

  it('lets org members draft but only owners and admins send and edit the brand', async () => {
    const created = await call(bob, 'POST', '/api/v1/invoices', { owner: `org:${orgId}`, kind: 'invoice' });
    expect(created.status).toBe(201);
    expect((await call(bob, 'POST', `/api/v1/invoices/${created.data.id}/send`)).status).toBe(403);
    expect((await call(bob, 'PUT', `/api/v1/invoices/brand?owner=org:${orgId}`, {
      logoUrl: null, businessName: 'X', taxId: '', email: '', phone: '', address: '', paymentInstructions: '',
      pixKey: '', pixCity: '', defaultTerms: '', footerNote: '', defaultHourlyRateCents: 5000, currency: 'BRL', paperTexture: 'none',
    })).status).toBe(403);
  });

  it('rejects a client of another owner and computes the total on the server', async () => {
    const other = await call(carol, 'POST', '/api/v1/invoices/clients?owner=me', { name: 'C', email: '', taxId: '', address: '', notes: '' });
    const q = await call(alice, 'POST', '/api/v1/invoices', { owner: 'me', kind: 'quote', projectName: 'X' });
    expect((await call(alice, 'PUT', `/api/v1/invoices/${q.data.id}`, draftOf(q.data, { clientId: other.data.id }))).status).toBe(404);

    const sent = await sentQuote(alice);
    expect(sent.totalCentsSnapshot).toBe(57600);
    expect(sent.publicToken).toMatch(/^[\w-]{32}$/);
    expect((await call(alice, 'PUT', `/api/v1/invoices/${sent.id}`, draftOf(sent))).code).toBe('NOT_EDITABLE');
  });

  it('serves the public link without internals and records the first outside view', async () => {
    const sent = await sentQuote(alice);
    const own = await call(alice, 'GET', `/api/v1/public/invoices/${sent.publicToken}`);
    expect(own.status).toBe(200);
    expect(own.data).not.toHaveProperty('notes');
    expect(own.data).not.toHaveProperty('events');
    expect(own.data).not.toHaveProperty('owner');
    expect((await call(alice, 'GET', `/api/v1/invoices/${sent.id}`)).data.viewedAt).toBeNull();

    await call(null, 'GET', `/api/v1/public/invoices/${sent.publicToken}`);
    const after = (await call(alice, 'GET', `/api/v1/invoices/${sent.id}`)).data;
    expect(after.viewedAt).not.toBeNull();
    expect(after.events.filter((e: { type: string }) => e.type === 'viewed')).toHaveLength(1);
  });

  it('approves with name and IP, freezes the contract copy, then converts and settles', async () => {
    const doc = await call(alice, 'POST', '/api/v1/documents', {
      title: `${PREFIX}contrato`,
      type: 'contract',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cláusula 1' }] }] },
    });
    expect(doc.status).toBe(201);
    const sent = await sentQuote(alice, 'me', { contractDocumentId: doc.data.id, contractTitle: 'ignored' });
    expect(sent.contractSnapshot.title).toBe(`${PREFIX}contrato`);

    const token = sent.publicToken;
    const pub = await call(null, 'GET', `/api/v1/public/invoices/${token}`);
    expect(JSON.stringify(pub.data.contract.content)).toContain('Cláusula 1');

    expect((await call(null, 'POST', `/api/v1/public/invoices/${token}/decision`, { decision: 'approve', name: 'Maria', acceptContract: false })).code)
      .toBe('CONTRACT_NOT_ACCEPTED');
    const approved = await call(null, 'POST', `/api/v1/public/invoices/${token}/decision`, { decision: 'approve', name: 'Maria', acceptContract: true });
    expect(approved.data.approval).toMatchObject({ name: 'Maria', contractTitle: `${PREFIX}contrato` });
    expect(approved.data.approval.ip).toBeTruthy();
    expect((await call(null, 'POST', `/api/v1/public/invoices/${token}/decision`, { decision: 'reject', reason: '' })).code)
      .toBe('INVALID_TRANSITION');

    const inv = await call(alice, 'POST', `/api/v1/invoices/${sent.id}/convert`);
    expect(inv.status).toBe(201);
    const invSent = await call(alice, 'POST', `/api/v1/invoices/${inv.data.id}/send`);
    expect(invSent.data.totalCentsSnapshot).toBe(57600);

    // Payments dated today: stats only count this month's receipts, fixed dates broke at month turn.
    const today = new Date().toISOString().slice(0, 10);
    expect((await call(alice, 'POST', `/api/v1/invoices/${inv.data.id}/payments`, { date: today, amountCents: 99999, method: 'pix', note: '' })).code)
      .toBe('INVALID_AMOUNT');
    const half = await call(alice, 'POST', `/api/v1/invoices/${inv.data.id}/payments`, { date: today, amountCents: 28800, method: 'pix', note: '' });
    expect(half.data.status).toBe('sent');
    const full = await call(alice, 'POST', `/api/v1/invoices/${inv.data.id}/payments`, { date: today, amountCents: 28800, method: 'transfer', note: '' });
    expect(full.data.status).toBe('paid');

    const stats = await call(alice, 'GET', '/api/v1/invoices/stats?owner=me');
    expect(stats.data.byCurrency[0]).toMatchObject({ currency: 'BRL', receivableCents: 0 });
  });

  it('blocks approval of an expired quote and revokes links', async () => {
    const expired = await sentQuote(alice, 'me', { validUntil: '2000-01-01' });
    expect((await call(null, 'POST', `/api/v1/public/invoices/${expired.publicToken}/decision`, { decision: 'approve', name: 'M', acceptContract: false })).code)
      .toBe('EXPIRED');

    const revoked = await call(alice, 'POST', `/api/v1/invoices/${expired.id}/link`, { action: 'revoke' });
    expect(revoked.data.publicToken).toBeNull();
    expect((await call(null, 'GET', `/api/v1/public/invoices/${expired.publicToken}`)).status).toBe(404);
  });
});
