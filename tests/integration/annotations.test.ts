import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Reader notes end to end: a reader marks and comments a chapter of a
 * published book, files a loose note under a tab, moves it on the board, and
 * nobody else can read or change them. Runs against the dev database through
 * app.inject; fixtures carry a per-run prefix and are purged after.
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
const PREFIX = `annot-${RUN_ID}-`;

let app: FastifyInstance;
let categoryId = '';

interface Account {
  username: string;
  token: string;
}

let author: Account;
let intruder: Account;
let reader: Account;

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

function api(account: Account, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${account.token}` },
    payload: payload as never,
  });
}

async function ok<T>(response: Awaited<ReturnType<typeof api>>): Promise<T> {
  expect(response.statusCode, response.body).toBeLessThan(300);
  return (response.json() as { data: T }).data;
}

async function publishedDoc(title: string, type = 'article'): Promise<string> {
  const doc = await ok<{ id: string }>(
    await api(author, 'POST', '/api/v1/documents', {
      title: `${PREFIX}${title}`,
      type,
      categoryId,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] },
    })
  );
  await ok(await api(author, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
  return doc.id;
}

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
  intruder = await createAccount('intruder');
  reader = await createAccount('reader');
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await purgeRows(sql, 'categories', 'slug', [`${PREFIX}category`]);
  await app.close();
  await sql.end();
});

interface Note {
  id: string;
  trailId: string | null;
  documentId: string | null;
  sectionId: string | null;
  anchor: { exact: string; prefix: string; suffix: string } | null;
  text: string;
  color: string | null;
  board: { x: number; y: number } | null;
  size: { w: number; h: number } | null;
  visibility: string;
  updatedAt: string;
}

/** A published book with one tab and one chapter, plus a published document outside it. */
async function trail() {
  const book = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}trail${Math.random()}`, categoryId }));
  const section = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/trails/${book.id}/sections`, { title: 'Base' }));
  const chapterDoc = await publishedDoc('chapter');
  const outsideDoc = await publishedDoc('outside');
  await ok(await api(author, 'POST', `/api/v1/trails/${book.id}/items`, { documentId: chapterDoc, sectionId: section.id }));
  await ok(await api(author, 'PATCH', `/api/v1/trails/${book.id}/publish`));
  return { trailId: book.id, sectionId: section.id, chapterDoc, outsideDoc };
}

describe('annotations', () => {
  it('marks, files, moves and lists a reader\'s notes', async () => {
    const t = await trail();
    const anchor = { exact: 'hello', prefix: '', suffix: '' };

    const marked = await ok<Note>(
      await api(reader, 'POST', '/api/v1/annotations', {
        trailId: t.trailId, documentId: t.chapterDoc, anchor, text: 'nota', color: 'oklch(0.72 0.15 250)',
      })
    );
    expect(marked).toMatchObject({ anchor, text: 'nota', board: null, size: null, visibility: 'private' });

    const loose = await ok<Note>(
      await api(reader, 'POST', '/api/v1/annotations', { trailId: t.trailId, sectionId: t.sectionId, text: 'solta' })
    );
    expect(loose.sectionId).toBe(t.sectionId);

    const moved = await ok<Note>(
      await api(reader, 'PATCH', `/api/v1/annotations/${loose.id}`, { board: { x: 40, y: -12.5 }, size: { w: 240, h: 160 } })
    );
    expect(moved.board).toEqual({ x: 40, y: -12.5 });
    expect(moved.size).toEqual({ w: 240, h: 160 });
    expect(moved.updatedAt).toBe(loose.updatedAt);

    const edited = await ok<Note>(await api(reader, 'PATCH', `/api/v1/annotations/${marked.id}`, { text: 'revista' }));
    expect(edited.text).toBe('revista');

    const inBook = await ok<Note[]>(await api(reader, 'GET', `/api/v1/annotations?trailId=${t.trailId}`));
    expect(inBook.map((n) => n.id)).toEqual([marked.id, loose.id]);
    const onDoc = await ok<Note[]>(await api(reader, 'GET', `/api/v1/annotations?documentId=${t.chapterDoc}`));
    expect(onDoc.map((n) => n.id)).toEqual([marked.id]);

    // A loose reading note: a document outside any book.
    const reading = await ok<Note>(
      await api(reader, 'POST', '/api/v1/annotations', { documentId: t.outsideDoc, anchor, text: '' })
    );
    expect(reading.trailId).toBeNull();

    await ok(await api(reader, 'DELETE', `/api/v1/annotations/${loose.id}`));
    const left = await ok<Note[]>(await api(reader, 'GET', `/api/v1/annotations?trailId=${t.trailId}`));
    expect(left.map((n) => n.id)).toEqual([marked.id]);
  });

  it('refuses notes outside what the reader can see or out of scope', async () => {
    const t = await trail();
    const draftTrail = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}draft` }));
    const draftDoc = await ok<{ id: string }>(
      await api(author, 'POST', '/api/v1/documents', {
        title: `${PREFIX}draftdoc`, type: 'article', categoryId,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
      })
    );
    const anchor = { exact: 'x', prefix: '', suffix: '' };
    const cases: [unknown, number[]][] = [
      [{ text: 'no scope' }, [400]],
      [{ trailId: t.trailId, anchor }, [400]],
      [{ documentId: t.outsideDoc, sectionId: t.sectionId }, [400]],
      [{ trailId: t.trailId, documentId: t.outsideDoc }, [400]],
      [{ trailId: draftTrail.id }, [404]],
      [{ documentId: draftDoc.id }, [404]],
      [{ trailId: t.trailId, color: 'url(https://x.test/a.png)' }, [400]],
      [{ trailId: t.trailId, board: { x: Number.MAX_VALUE, y: 0 } }, [400]],
    ];
    for (const [payload, codes] of cases) {
      const r = await api(reader, 'POST', '/api/v1/annotations', payload);
      expect(codes, `${JSON.stringify(payload)} -> ${r.statusCode} ${r.body}`).toContain(r.statusCode);
    }
    const noFilter = await api(reader, 'GET', '/api/v1/annotations');
    expect(noFilter.statusCode).toBe(400);
  });

  it("keeps a reader's notes private", async () => {
    const t = await trail();
    const note = await ok<Note>(await api(reader, 'POST', '/api/v1/annotations', { trailId: t.trailId, text: 'minha' }));

    const theirs = await ok<Note[]>(await api(intruder, 'GET', `/api/v1/annotations?trailId=${t.trailId}`));
    expect(theirs).toEqual([]);
    const authorView = await ok<Note[]>(await api(author, 'GET', `/api/v1/annotations?trailId=${t.trailId}`));
    expect(authorView).toEqual([]);
    for (const r of [
      await api(intruder, 'PATCH', `/api/v1/annotations/${note.id}`, { text: 'hijack' }),
      await api(intruder, 'DELETE', `/api/v1/annotations/${note.id}`),
    ]) {
      expect([403, 404], r.body).toContain(r.statusCode);
    }
  });

  it("refuses notes on a private author's book and documents", async () => {
    const t = await trail();
    await ok(await api(author, 'PATCH', '/api/v1/profiles/me', { isPrivate: true }));
    try {
      expect((await api(reader, 'POST', '/api/v1/annotations', { trailId: t.trailId })).statusCode).toBe(404);
      expect((await api(reader, 'POST', '/api/v1/annotations', { documentId: t.outsideDoc })).statusCode).toBe(404);
      expect((await api(author, 'POST', '/api/v1/annotations', { trailId: t.trailId })).statusCode).toBe(201);
    } finally {
      await ok(await api(author, 'PATCH', '/api/v1/profiles/me', { isPrivate: false }));
    }
  });
});
