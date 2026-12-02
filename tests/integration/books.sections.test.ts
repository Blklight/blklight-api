import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Book sections (the dossier's tabs) end to end: an author files chapters
 * under sections, the public book returns them with each document's type and
 * author, and another account can't touch them. Runs against the dev database
 * through app.inject; fixtures carry a per-run prefix and are purged after.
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
const PREFIX = `bsec-${RUN_ID}-`;

let app: FastifyInstance;
let categoryId = '';

interface Account {
  username: string;
  token: string;
}

let author: Account;
let intruder: Account;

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

function api(account: Account | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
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
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await purgeRows(sql, 'categories', 'slug', [`${PREFIX}category`]);
  await app.close();
  await sql.end();
});

describe('book sections', () => {
  it('files chapters under sections and returns them in the public book', async () => {
    const book = await ok<{ id: string; slug: string; code: string | null }>(
      await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}trilha`, categoryId, code: 'TRL-001' })
    );
    expect(book.code).toBe('TRL-001');

    const base = await ok<{ id: string; position: number }>(
      await api(author, 'POST', `/api/v1/books/${book.id}/sections`, { title: 'Fundamentos', color: 'oklch(0.72 0.15 250)' })
    );
    const state = await ok<{ id: string; position: number }>(
      await api(author, 'POST', `/api/v1/books/${book.id}/sections`, { title: 'Estado', color: '#E59400' })
    );
    expect([base.position, state.position]).toEqual([1, 2]);

    const lesson = await publishedDoc('licao');
    const tutorial = await publishedDoc('tutorial', 'tutorial');
    const loose = await publishedDoc('solta');
    const first = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: lesson, sectionId: base.id })
    );
    const second = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: tutorial })
    );
    await ok(await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: loose }));
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${second.id}`, { sectionId: state.id }));
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/sections/${state.id}`, { title: 'Estado e efeitos' }));
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/publish`));

    const full = await ok<{
      code: string;
      sections: { id: string; title: string; color: string | null }[];
      chapters: {
        id: string;
        sectionId: string | null;
        document: { typeName: string; author: { username: string }; publishedAt: string | null };
      }[];
    }>(await api(intruder, 'GET', `/api/v1/books/${author.username}/${book.slug}`));

    expect(full.code).toBe('TRL-001');
    expect(full.sections.map((s) => s.title)).toEqual(['Fundamentos', 'Estado e efeitos']);
    expect(full.sections[0]!.color).toBe('oklch(0.72 0.15 250)');
    expect(full.chapters.map((c) => c.sectionId)).toEqual([base.id, state.id, null]);
    expect(full.chapters.map((c) => c.document.typeName)).toEqual(['article', 'tutorial', 'article']);
    expect(full.chapters[0]!.document.author.username).toBe(author.username);
    expect(full.chapters[0]!.document.publishedAt).toBeTruthy();

    // Deleting a section keeps its chapters, without a section.
    await ok(await api(author, 'DELETE', `/api/v1/books/${book.id}/sections/${base.id}`));
    const after = await ok<{ chapters: { id: string; sectionId: string | null }[] }>(
      await api(author, 'GET', `/api/v1/books/${author.username}/${book.slug}`)
    );
    expect(after.chapters.find((c) => c.id === first.id)?.sectionId).toBeNull();
  });

  it("rejects a section from another book and colors that aren't plain", async () => {
    const a = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}a` }));
    const b = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}b` }));
    const other = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/books/${b.id}/sections`, { title: 'B' }));
    const doc = await publishedDoc('cross');

    const cross = await api(author, 'POST', `/api/v1/books/${a.id}/chapters`, { documentId: doc, sectionId: other.id });
    expect(cross.statusCode).toBe(400);

    for (const color of ['url(https://x.test/a.png)', 'var(--x)', 'red', 'oklch(1 1 1) url(x)']) {
      const bad = await api(author, 'POST', `/api/v1/books/${a.id}/sections`, { title: 'X', color });
      expect(bad.statusCode, color).toBe(400);
    }
  });

  it("does not let another user add, edit or delete a book's sections", async () => {
    const book = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}priv` }));
    const section = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/books/${book.id}/sections`, { title: 'Minha' })
    );
    const denied = [
      await api(intruder, 'POST', `/api/v1/books/${book.id}/sections`, { title: 'hijack' }),
      await api(intruder, 'PATCH', `/api/v1/books/${book.id}/sections/${section.id}`, { title: 'hijack' }),
      await api(intruder, 'DELETE', `/api/v1/books/${book.id}/sections/${section.id}`),
    ];
    for (const r of denied) expect([403, 404], r.body).toContain(r.statusCode);
  });

  it('reads a published book without a session, and hides a private author\'s book', async () => {
    const owner = await createAccount(`priv${Math.random().toString(36).slice(2, 6)}`);
    const doc = await ok<{ id: string }>(
      await api(owner, 'POST', '/api/v1/documents', {
        title: `${PREFIX}pdoc`,
        type: 'article',
        categoryId,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
      })
    );
    await ok(await api(owner, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
    const book = await ok<{ id: string; slug: string }>(
      await api(owner, 'POST', '/api/v1/books', { title: `${PREFIX}pub`, categoryId })
    );
    await ok(await api(owner, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: doc.id }));
    await ok(await api(owner, 'PATCH', `/api/v1/books/${book.id}/publish`));
    const url = `/api/v1/books/${owner.username}/${book.slug}`;

    const anonymous = await ok<{ chapters: { progress?: unknown }[]; progress?: unknown }>(await api(null, 'GET', url));
    expect(anonymous.chapters).toHaveLength(1);
    expect(anonymous.progress).toBeUndefined();
    expect(anonymous.chapters[0]!.progress).toBeUndefined();

    // Other book routes still need a session.
    expect((await api(null, 'GET', '/api/v1/books/me')).statusCode).toBe(401);
    expect((await api(null, 'POST', '/api/v1/books', { title: 'x' })).statusCode).toBe(401);

    await ok(await api(owner, 'PATCH', '/api/v1/profiles/me', { isPrivate: true }));
    expect((await api(null, 'GET', url)).statusCode).toBe(404);
    expect((await api(intruder, 'GET', url)).statusCode).toBe(404);
    expect((await api(owner, 'GET', url)).statusCode).toBe(200);
  });
});
