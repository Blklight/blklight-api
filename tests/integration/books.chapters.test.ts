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
const PREFIX = `bchap-${RUN_ID}-`;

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

describe('book chapters and reading', () => {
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

    const anonymous = await ok<{
      chapters: { kind: string; progress?: unknown }[];
      progress?: unknown;
      publishedAt: string | null;
      updatedAt: string;
    }>(await api(null, 'GET', url));
    expect(anonymous.chapters.map((c) => c.kind)).toEqual(['toc', 'chapter']);
    expect(anonymous.publishedAt).toBeTruthy();
    expect(Date.parse(anonymous.updatedAt)).toBeGreaterThanOrEqual(Date.parse(anonymous.publishedAt!));
    expect(anonymous.progress).toBeUndefined();
    expect(anonymous.chapters[1]!.progress).toBeUndefined();

    // Back to draft: the public page goes, the first publication date stays.
    await ok(await api(owner, 'PATCH', `/api/v1/books/${book.id}/unpublish`));
    expect((await api(null, 'GET', url)).statusCode).toBe(404);
    expect((await api(owner, 'PATCH', `/api/v1/books/${book.id}/unpublish`)).statusCode).toBe(400);
    expect((await api(intruder, 'PATCH', `/api/v1/books/${book.id}/unpublish`)).statusCode).toBe(404);
    await ok(await api(owner, 'PATCH', `/api/v1/books/${book.id}/publish`));
    const again = await ok<{ publishedAt: string }>(await api(null, 'GET', url));
    expect(again.publishedAt).toBe(anonymous.publishedAt);

    // Other book routes still need a session.
    expect((await api(null, 'GET', '/api/v1/books/me')).statusCode).toBe(401);
    expect((await api(null, 'POST', '/api/v1/books', { title: 'x' })).statusCode).toBe(401);

    await ok(await api(owner, 'PATCH', '/api/v1/profiles/me', { isPrivate: true }));
    expect((await api(null, 'GET', url)).statusCode).toBe(404);
    expect((await api(intruder, 'GET', url)).statusCode).toBe(404);
    expect((await api(owner, 'GET', url)).statusCode).toBe(200);
  });

  it('edits a published book: insert, swap, move and remove chapters, and the owner reads drafts', async () => {
    const book = await ok<{ id: string; slug: string }>(
      await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}edit`, categoryId })
    );
    const draft = await ok<{ status: string; chapters: { id: string; kind: string }[] }>(await api(author, 'GET', `/api/v1/books/${book.id}`));
    expect(draft).toMatchObject({ status: 'draft', chapters: [{ kind: 'toc' }] });
    // This book goes without a contents page.
    await ok(await api(author, 'DELETE', `/api/v1/books/${book.id}/chapters/${draft.chapters[0]!.id}`));
    expect([403, 404]).toContain((await api(intruder, 'GET', `/api/v1/books/${book.id}`)).statusCode);

    const [d1, d2, d3, d4] = [await publishedDoc('e1'), await publishedDoc('e2'), await publishedDoc('e3'), await publishedDoc('e4')];
    const c1 = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: d1 }));
    const c2 = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: d2 }));
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/publish`));

    // Published: a reader stops on chapter 2.
    await ok(await api(intruder, 'PATCH', `/api/v1/books/${book.id}/progress/${c2.id}`));

    const order = async () =>
      (await ok<{ chapters: { id: string; position: number }[] }>(await api(author, 'GET', `/api/v1/books/${book.id}`)))
        .chapters.map((c) => [c.id, c.position]);

    const c3 = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: d3, position: 1 }));
    expect(await order()).toEqual([[c3.id, 1], [c1.id, 2], [c2.id, 3]]);

    // A plain swap used to hit the (book, position) unique constraint.
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/reorder`, {
      chapters: [{ id: c1.id, position: 1 }, { id: c3.id, position: 2 }, { id: c2.id, position: 3 }],
    }));
    expect(await order()).toEqual([[c1.id, 1], [c3.id, 2], [c2.id, 3]]);
    const partial = await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/reorder`, { chapters: [{ id: c1.id, position: 2 }] });
    expect(partial.statusCode).toBe(400);

    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${c2.id}`, { position: 1, introText: 'comece' }));
    expect(await order()).toEqual([[c2.id, 1], [c1.id, 2], [c3.id, 3]]);

    // Removing the chapter the reader stopped on keeps the book readable for them.
    await ok(await api(author, 'DELETE', `/api/v1/books/${book.id}/chapters/${c2.id}`));
    expect(await order()).toEqual([[c1.id, 1], [c3.id, 2]]);
    const forReader = await ok<{ progress?: { lastChapterId: string | null } }>(
      await api(intruder, 'GET', `/api/v1/books/${author.username}/${book.slug}`)
    );
    expect(forReader.progress?.lastChapterId).toBeNull();

    await ok(await api(author, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: d4 }));
    expect((await order()).map(([, p]) => p)).toEqual([1, 2, 3]);
  });

  it("lists an author's published books for their shelf, with the reader's progress", async () => {
    const owner = await createAccount(`shelf${Math.random().toString(36).slice(2, 6)}`);
    const doc = await ok<{ id: string }>(
      await api(owner, 'POST', '/api/v1/documents', {
        title: `${PREFIX}sdoc`,
        type: 'article',
        categoryId,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
      })
    );
    await ok(await api(owner, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
    const book = await ok<{ id: string }>(await api(owner, 'POST', '/api/v1/books', { title: `${PREFIX}shelf`, categoryId }));
    const chapter = await ok<{ id: string }>(await api(owner, 'POST', `/api/v1/books/${book.id}/chapters`, { documentId: doc.id }));
    await ok(await api(owner, 'PATCH', `/api/v1/books/${book.id}/publish`));
    await ok(await api(owner, 'POST', '/api/v1/books', { title: `${PREFIX}draft-shelf` }));

    const url = `/api/v1/books?author=${owner.username}`;
    const shelf = await ok<{ author: { username: string }; books: { id: string }[] }>(await api(null, 'GET', url));
    expect(shelf.author.username).toBe(owner.username);
    expect(shelf.books).toEqual([
      expect.objectContaining({ id: book.id, chapterCount: 1, category: { name: `${PREFIX}Category`, slug: `${PREFIX}category` } }),
    ]);
    expect(shelf.books[0]).not.toHaveProperty('progress');

    // Without ?author= the feed still needs a session.
    expect((await api(null, 'GET', '/api/v1/books')).statusCode).toBe(401);

    await ok(await api(intruder, 'PATCH', `/api/v1/books/${book.id}/progress/${chapter.id}`));
    const mine = await ok<{ books: { progress?: unknown }[] }>(await api(intruder, 'GET', url));
    expect(mine.books[0]!.progress).toEqual({ read: 1, lastChapterId: chapter.id });

    await ok(await api(owner, 'PATCH', '/api/v1/profiles/me', { isPrivate: true }));
    expect((await api(null, 'GET', url)).statusCode).toBe(404);
    expect((await api(owner, 'GET', url)).statusCode).toBe(200);
  });

  it('builds a book from typed sections, each saved on its own', async () => {
    const book = await ok<{ id: string; slug: string }>(
      await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}sections`, categoryId })
    );
    const add = (body: unknown) => api(author, 'POST', `/api/v1/books/${book.id}/chapters`, body);
    const text = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

    const dedication = await ok<{ id: string; kind: string }>(await add({ kind: 'dedication', position: 1 }));
    expect(dedication.kind).toBe('dedication');
    const chapter = await ok<{ id: string }>(await add({ title: 'Primeiro' }));
    const linked = await ok<{ id: string }>(await add({ documentId: await publishedDoc('linked') }));
    await ok(await add({ kind: 'acknowledgements', title: 'Agradecimentos' }));

    // Only a chapter points at a document; there is one contents page; it has no text.
    expect((await add({ kind: 'preface', documentId: await publishedDoc('nope') })).statusCode).toBe(400);
    expect((await add({ kind: 'toc' })).statusCode).toBe(409);
    const own = await ok<{ chapters: { id: string; kind: string }[] }>(await api(author, 'GET', `/api/v1/books/${book.id}`));
    expect(own.chapters.map((c) => c.kind)).toEqual(['dedication', 'toc', 'chapter', 'chapter', 'acknowledgements']);
    const toc = own.chapters[1]!.id;
    expect((await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${toc}`, { content: text('x') })).statusCode).toBe(400);
    expect((await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${linked.id}`, { content: text('x') })).statusCode).toBe(400);

    // Empty sections block publishing and are named.
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${chapter.id}`, { content: text('era uma vez') }));
    const blocked = await api(author, 'PATCH', `/api/v1/books/${book.id}/publish`);
    expect(blocked.statusCode).toBe(400);
    expect(blocked.body).toContain('dedication');
    expect(blocked.body).toContain('Agradecimentos');

    const ack = own.chapters[4]!.id;
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${dedication.id}`, { content: text('Para M.') }));
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${ack}`, { content: text('Obrigado.') }));
    expect((await api(null, 'GET', `/api/v1/books/${author.username}/${book.slug}`)).statusCode).toBe(404);

    // The contents moves like any section.
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/chapters/${toc}`, { position: 1 }));
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}/publish`));

    const pub = await ok<{ chapters: { kind: string; title: string | null; content: unknown; document: unknown }[] }>(
      await api(null, 'GET', `/api/v1/books/${author.username}/${book.slug}`)
    );
    expect(pub.chapters.map((c) => c.kind)).toEqual(['toc', 'dedication', 'chapter', 'chapter', 'acknowledgements']);
    expect(pub.chapters[2]).toMatchObject({ title: 'Primeiro', document: null, content: text('era uma vez') });
    expect(pub.chapters[3]!.document).toMatchObject({ typeName: 'article' });

    // Only chapters count, and only chapters take reading progress.
    const shelf = await ok<{ books: { id: string; chapterCount: number }[] }>(
      await api(null, 'GET', `/api/v1/books?author=${author.username}`)
    );
    expect(shelf.books.find((b) => b.id === book.id)?.chapterCount).toBe(2);
    expect((await api(intruder, 'PATCH', `/api/v1/books/${book.id}/progress/${dedication.id}`)).statusCode).toBe(404);
    await ok(await api(intruder, 'PATCH', `/api/v1/books/${book.id}/progress/${chapter.id}`));
  });

  it("keeps the book's face and the new cover style", async () => {
    const book = await ok<{ id: string; face: string }>(
      await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}cover` })
    );
    expect(book.face).toBe('serif');
    const style = { mode: 'model', model: 'band', background: '#1b1f2a', accent: '#e0902f', bandDirection: 'diagonal', bandAt: 40, logo: 'corner', textures: ['grain', 'veil'] };
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}`, { face: 'mono', coverStyle: style }));
    const read = await ok<{ face: string; coverStyle: unknown }>(await api(author, 'GET', `/api/v1/books/${book.id}`));
    expect(read.face).toBe('mono');
    expect(read.coverStyle).toEqual(style);
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}`, { coverStyle: { mode: 'plain', palette: 'ink' } }));
    expect((await ok<{ coverStyle: unknown }>(await api(author, 'GET', `/api/v1/books/${book.id}`))).coverStyle).toEqual({ mode: 'plain' });
    expect((await api(author, 'PATCH', `/api/v1/books/${book.id}`, { coverStyle: { background: '#ffffff' } })).statusCode).toBe(400);
    expect((await api(author, 'PATCH', `/api/v1/books/${book.id}`, { coverStyle: { mode: 'plain', background: 'red' } })).statusCode).toBe(400);
    expect((await api(author, 'PATCH', `/api/v1/books/${book.id}`, { face: 'comic' })).statusCode).toBe(400);
    expect((await api(author, 'PATCH', `/api/v1/books/${book.id}`, { coverStyle: { mode: 'plain', textures: ['wood'] } })).statusCode).toBe(400);
    await ok(await api(author, 'PATCH', `/api/v1/books/${book.id}`, { coverStyle: null }));
    expect((await ok<{ coverStyle: unknown }>(await api(author, 'GET', `/api/v1/books/${book.id}`))).coverStyle).toBeNull();
  });

  it('folds accents into the book address', async () => {
    const book = await ok<{ id: string; slug: string }>(
      await api(author, 'POST', '/api/v1/books', { title: `${PREFIX}Estações do quintal` })
    );
    expect(book.slug).toBe(`${PREFIX}estacoes-do-quintal`);
  });
});
