import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * GET /profiles/:username privacy, self view and follow counts against the
 * real dev database. Fixtures carry a per-run prefix and are purged in afterAll.
 */
vi.mock('../../src/config/env', async () => {
  const { config: loadEnv } = await import('dotenv');
  loadEnv({ path: '.env.development', override: true });
  process.env.NODE_ENV = 'development';
  const actual = await vi.importActual<typeof import('../../src/config/env')>('../../src/config/env');
  return {
    ...actual,
    env: {
      ...actual.env,
      FEATURE_EMAIL: false,
      FEATURE_OAUTH: false,
      FEATURE_MEMORY: false,
      LOG_LEVEL: 'silent',
    },
  };
});

import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app';
import { createUser } from '../../src/features/auth/auth.service';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `prof-${RUN_ID}-`;
const PASSWORD = 'Password123!';

let app: FastifyInstance;

async function account(label: string) {
  const email = `${PREFIX}${label}@example.test`;
  const username = `${PREFIX}${label}`.replace(/[^a-z0-9_]/g, '_').slice(0, 30);
  await createUser(email, username, PASSWORD);
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { identifier: email, password: PASSWORD } });
  return { username, token: response.json().data.accessToken as string };
}

const get = (url: string, token?: string) =>
  app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });
const send = (method: 'POST' | 'PATCH', url: string, token: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

beforeAll(async () => {
  expect(SQL_URL).not.toBe('');
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await app.close();
  await sql.end();
});

const job = { title: 'Editor', company: 'Acme', location: null, start: '2024-03', end: null, description: 'Revisão' };

describe('PATCH /profiles/me experiences', () => {
  it('rejects a job that ends before it starts', async () => {
    const owner = await account('dates');
    const response = await send('PATCH', '/api/v1/profiles/me', owner.token, {
      experiences: [{ ...job, start: '2025-01', end: '2024-12' }],
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('PATCH /profiles/me social links', () => {
  it('keeps the extra networks and drops unknown keys', async () => {
    const owner = await account('links');
    const response = await send('PATCH', '/api/v1/profiles/me', owner.token, {
      socialLinks: { github: 'ana', youtube: 'ana', mastodon: 'https://mastodon.social/@ana', myspace: 'ana' },
    });
    expect(response.statusCode).toBe(200);
    const links = response.json().data.socialLinks;
    expect(links).toMatchObject({ github: 'ana', youtube: 'ana', mastodon: 'https://mastodon.social/@ana' });
    expect(links).not.toHaveProperty('myspace');
  });
});

describe('GET /profiles/:username on a private profile', () => {
  it('hides both bios and the cover from strangers, shows them to the owner and to accepted followers', async () => {
    const owner = await account('owner');
    const fan = await account('fan');
    await send('PATCH', '/api/v1/profiles/me', owner.token, { bio: 'public', bioPrivate: 'secret', coverUrl: 'https://example.test/cover.webp', coverSettings: { filter: 'noir' }, experiences: [job], isPrivate: true });
    const url = `/api/v1/profiles/${owner.username}`;

    const stranger = (await get(url)).json().data;
    expect(stranger).toMatchObject({ bio: null, bioPrivate: null, coverUrl: null, coverSettings: null, experiences: [], isSelf: false, followersCount: 0 });

    const self = (await get(url, owner.token)).json().data;
    expect(self).toMatchObject({ bio: 'public', bioPrivate: 'secret', coverUrl: 'https://example.test/cover.webp', coverSettings: { filter: 'noir' }, experiences: [job], isSelf: true });
    expect((await get('/api/v1/profiles/me', owner.token)).json().data.coverUrl).toBe('https://example.test/cover.webp');
    expect((await get(`${url}/followers`, owner.token)).json().data.hidden).toBeUndefined();

    await send('POST', `${url}/follow`, fan.token);
    expect((await get(url, fan.token)).json().data).toMatchObject({ bioPrivate: null, followStatus: 'pending' });

    const [request] = (await get('/api/v1/follows/requests', owner.token)).json().data;
    await send('POST', `/api/v1/follows/requests/${request.id}/accept`, owner.token);

    const follower = (await get(url, fan.token)).json().data;
    expect(follower).toMatchObject({ bio: 'public', bioPrivate: 'secret', followersCount: 1 });
    expect((await get(`/api/v1/profiles/${fan.username}`)).json().data.followingCount).toBe(1);
  });
});
