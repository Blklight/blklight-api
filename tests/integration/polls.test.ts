import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Polls inside an article: who sees the result, changing a vote, closing and
 * editing. Runs against the dev database through app.inject; fixtures carry a
 * per-run prefix and are purged after.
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
      RATE_LIMIT_DOCS_CREATE_MAX: 1000,
      RATE_LIMIT_DOCS_PUBLISH_MAX: 1000,
      FEATURE_CODE_SANDBOX: false,
      LOG_LEVEL: 'silent',
    },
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
import { categories } from '../../src/features/categories/categories.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `pol-${RUN_ID}-`;

let app: FastifyInstance;
let categoryId = '';

interface Account {
  username: string;
  token: string;
}

let author: Account;
let reader: Account;
let other: Account;

async function createAccount(label: string): Promise<Account> {
  const username = `${PREFIX}${label}`.replace(/[^a-z0-9_]/g, '_').slice(0, 60);
  const { user } = await createUser(`${PREFIX}${label}@example.test`, username, 'Password123!');
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, user.id)).limit(1);
  const token = app.jwt.sign(
    { userId: user.id, email: user.email, role: user.role },
    { expiresIn: env.JWT_ACCESS_EXPIRES_IN }
  );
  return { username: profile!.username, token };
}

function api(account: Account | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    headers: account ? { authorization: `Bearer ${account.token}` } : {},
    payload: payload as never,
  });
}

async function ok<T>(response: Awaited<ReturnType<typeof api>>): Promise<T> {
  expect(response.statusCode, response.body).toBeLessThan(300);
  return (response.json() as { data: T }).data;
}

const SINGLE = {
  id: 'p1',
  question: 'Qual?',
  options: [{ id: 'a', label: 'React' }, { id: 'b', label: 'Vue' }, { id: 'c', label: 'Svelte' }],
  multiple: false,
  closed: false,
};
const MULTIPLE = { ...SINGLE, id: 'p2', multiple: true };
const text = (...polls: object[]) => ({
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'hello' }] },
    ...polls.map((attrs) => ({ type: 'poll', attrs })),
  ],
});

async function article(title: string, content: object, publish = true): Promise<string> {
  const doc = await ok<{ id: string }>(
    await api(author, 'POST', '/api/v1/documents', { title: `${PREFIX}${title}`, type: 'article', categoryId, content })
  );
  if (publish) await ok(await api(author, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
  return doc.id;
}
const edit = async (id: string, content: object) => ok(await api(author, 'PATCH', `/api/v1/documents/${id}`, { content }));

interface Result {
  pollId: string;
  closed: boolean;
  totalVotes: number;
  myVote: string[];
  counts: Record<string, number> | null;
}
const polls = async (account: Account | null, id: string) =>
  ok<Result[]>(await api(account, 'GET', `/api/v1/documents/${id}/polls`));
const vote = (account: Account | null, id: string, poll: string, optionIds: string[]) =>
  api(account, 'PUT', `/api/v1/documents/${id}/polls/${poll}/vote`, { optionIds });

beforeAll(async () => {
  expect(SQL_URL).not.toBe('');
  app = await buildApp();
  await app.ready();
  const [category] = await db
    .insert(categories)
    .values({ id: createId(), name: `${PREFIX}Category`, slug: `${PREFIX}category`, createdAt: new Date() })
    .returning({ id: categories.id });
  categoryId = category!.id;
  author = await createAccount('author');
  reader = await createAccount('reader');
  other = await createAccount('other');
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await purgeRows(sql, 'categories', 'slug', [`${PREFIX}category`]);
  await app.close();
  await sql.end();
});

describe('polls', () => {
  it('shows the result to the author and to who voted, and only the total to the others', async () => {
    const id = await article('resultado', text(SINGLE));
    expect(await polls(null, id)).toEqual([{ pollId: 'p1', closed: false, totalVotes: 0, myVote: [], counts: null }]);

    const mine = await ok<Result>(await vote(reader, id, 'p1', ['a']));
    expect(mine).toEqual({ pollId: 'p1', closed: false, totalVotes: 1, myVote: ['a'], counts: { a: 1, b: 0, c: 0 } });

    for (const account of [null, other]) {
      expect((await polls(account, id))[0]).toMatchObject({ totalVotes: 1, myVote: [], counts: null });
    }
    expect((await polls(author, id))[0]).toMatchObject({ myVote: [], counts: { a: 1, b: 0, c: 0 } });
  });

  it('answers 401 to an expired session instead of treating it as a visitor', async () => {
    const id = await article('sessao', text(SINGLE));
    expect((await api({ username: '', token: 'expired' }, 'GET', `/api/v1/documents/${id}/polls`)).statusCode).toBe(401);
  });

  it('keeps the last vote, one per person', async () => {
    const id = await article('mudar', text(SINGLE));
    await ok(await vote(reader, id, 'p1', ['a']));
    await ok(await vote(other, id, 'p1', ['a']));
    const changed = await ok<Result>(await vote(reader, id, 'p1', ['b']));
    expect(changed).toMatchObject({ totalVotes: 2, myVote: ['b'], counts: { a: 1, b: 1, c: 0 } });
  });

  it('counts people, not options, when several can be picked', async () => {
    const id = await article('varias', text(SINGLE, MULTIPLE));
    await ok(await vote(reader, id, 'p2', ['c', 'a', 'a']));
    await ok(await vote(other, id, 'p2', ['a']));
    const [single, multiple] = await polls(reader, id);
    expect(single).toMatchObject({ pollId: 'p1', totalVotes: 0, counts: null });
    expect(multiple).toMatchObject({ totalVotes: 2, myVote: ['a', 'c'], counts: { a: 2, b: 0, c: 1 } });
  });

  it('refuses votes that do not fit the poll', async () => {
    const id = await article('recusa', text(SINGLE));
    expect((await vote(null, id, 'p1', ['a'])).statusCode).toBe(401);
    for (const options of [[], ['x'], ['a', 'b']]) {
      expect((await vote(reader, id, 'p1', options)).statusCode).toBe(400);
    }
    expect((await vote(reader, id, 'nope', ['a'])).statusCode).toBe(404);
    expect((await polls(author, id))[0]!.totalVotes).toBe(0);
  });

  it('shows everyone the result once closed, takes no vote, and reopens', async () => {
    const id = await article('encerrar', text(SINGLE));
    await ok(await vote(reader, id, 'p1', ['a']));
    await edit(id, text({ ...SINGLE, closed: true }));
    expect((await polls(null, id))[0]).toMatchObject({ closed: true, counts: { a: 1, b: 0, c: 0 } });
    expect((await vote(other, id, 'p1', ['b'])).statusCode).toBe(400);
    await edit(id, text(SINGLE));
    expect((await polls(null, id))[0]!.counts).toBeNull();
    await ok(await vote(other, id, 'p1', ['b']));
  });

  it('drops the votes of a removed option and lets those people vote again', async () => {
    const id = await article('opcao', text(SINGLE));
    await ok(await vote(reader, id, 'p1', ['c']));
    await edit(id, text({ ...SINGLE, options: SINGLE.options.slice(0, 2) }));
    expect((await polls(reader, id))[0]).toMatchObject({ totalVotes: 0, myVote: [], counts: null });
    expect(await ok<Result>(await vote(reader, id, 'p1', ['a']))).toMatchObject({ totalVotes: 1, counts: { a: 1, b: 0 } });
  });

  it('hides drafts and private authors, and leaves unfinished polls out', async () => {
    const unfinished = [{ ...SINGLE, id: 'x', question: ' ' }, { ...SINGLE, id: 'y', options: [SINGLE.options[0]] }, { id: 3 }];
    const draft = await article('rascunho', text(...unfinished, SINGLE), false);
    expect((await polls(author, draft)).map((p) => p.pollId)).toEqual(['p1']);
    expect((await api(reader, 'GET', `/api/v1/documents/${draft}/polls`)).statusCode).toBe(404);
    expect((await vote(author, draft, 'p1', ['a'])).statusCode).toBe(404);

    const id = await article('privado', text(SINGLE));
    await db.update(profiles).set({ isPrivate: true }).where(eq(profiles.username, author.username));
    try {
      expect((await api(null, 'GET', `/api/v1/documents/${id}/polls`)).statusCode).toBe(404);
      expect((await vote(reader, id, 'p1', ['a'])).statusCode).toBe(404);
    } finally {
      await db.update(profiles).set({ isPrivate: false }).where(eq(profiles.username, author.username));
    }
  });
});
