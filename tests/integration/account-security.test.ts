import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * GET /auth/account and POST /auth/change-password against the real dev
 * database. Fixtures carry a per-run prefix and are purged in afterAll.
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
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../../src/db/index';
import { buildApp } from '../../src/app';
import { createUser } from '../../src/features/auth/auth.service';
import { users } from '../../src/features/auth/auth.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `acct-${RUN_ID}-`;
const PASSWORD = 'Password123!';
const NEW_PASSWORD = 'Changed456#';

let app: FastifyInstance;

async function login(identifier: string, password: string) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { identifier, password } });
  const refresh = response.cookies.find((c) => c.name === 'refreshToken')?.value;
  const token = response.statusCode === 200 ? (response.json().data.accessToken as string) : '';
  return { status: response.statusCode, token, refresh };
}

const refresh = (cookie: string | undefined) =>
  app.inject({ method: 'POST', url: '/api/v1/auth/refresh', cookies: { refreshToken: cookie ?? '' } });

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

describe('GET /auth/account', () => {
  it('lists the login methods of the signed-in account', async () => {
    const email = `${PREFIX}methods@example.test`;
    await createUser(email, `${PREFIX}methods`.replace(/[^a-z0-9_]/g, '_').slice(0, 30), PASSWORD);
    const { token } = await login(email, PASSWORD);

    const response = await app.inject({ method: 'GET', url: '/api/v1/auth/account', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ hasPassword: true, providers: [] });

    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/account' })).statusCode).toBe(401);
  });
});

describe('POST /auth/change-password', () => {
  it('needs the current password, keeps this session and revokes the others', async () => {
    const email = `${PREFIX}change@example.test`;
    await createUser(email, `${PREFIX}change`.replace(/[^a-z0-9_]/g, '_').slice(0, 30), PASSWORD);
    const mine = await login(email, PASSWORD);
    const other = await login(email, PASSWORD);
    const change = (payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/change-password',
        headers: { authorization: `Bearer ${mine.token}` },
        cookies: { refreshToken: mine.refresh ?? '' },
        payload,
      });

    expect((await change({ currentPassword: 'Wrong123!', newPassword: NEW_PASSWORD })).statusCode).toBe(400);
    expect((await change({ newPassword: NEW_PASSWORD })).statusCode).toBe(400);
    expect((await change({ currentPassword: PASSWORD, newPassword: 'weakpassword' })).statusCode).toBe(400);
    expect((await change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).statusCode).toBe(200);

    expect((await refresh(mine.refresh)).statusCode).toBe(200);
    expect((await refresh(other.refresh)).statusCode).toBe(401);
    expect((await login(email, PASSWORD)).status).toBe(401);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });

  it('sets a first password on an account without one', async () => {
    const email = `${PREFIX}oauth@example.test`;
    const { user } = await createUser(email, `${PREFIX}oauth`.replace(/[^a-z0-9_]/g, '_').slice(0, 30), PASSWORD);
    const { token } = await login(email, PASSWORD);
    await db.update(users).set({ passwordHash: null, salt: null, githubId: `gh-${RUN_ID}` }).where(eq(users.id, user.id));

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { authorization: `Bearer ${token}` },
      payload: { newPassword: NEW_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });
});
