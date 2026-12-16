import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Notebook end to end: private page tree (create, nest, move, archive),
 * pages never published or listed, and another account can't touch them. Runs against the dev database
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
const PREFIX = `nbk-${RUN_ID}-`;

let app: FastifyInstance;

interface Account {
  username: string;
  token: string;
}

let author: Account;
let intruder: Account;
let categoryId = '';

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

type Page = { id: string; title: string; parentId: string | null; position: number };

const tree = async (account: Account) => ok<Page[]>(await api(account, 'GET', '/api/v1/notebook/tree'));
const newPage = async (title: string, parentId?: string) =>
  ok<Page>(await api(author, 'POST', '/api/v1/notebook/pages', { title: `${PREFIX}${title}`, parentId }));
const childrenIds = (pages: Page[], parentId: string | null) =>
  pages.filter((p) => p.parentId === parentId).sort((a, b) => a.position - b.position).map((p) => p.id);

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
  for (const who of [author, intruder]) await ok(await api(who, 'POST', '/api/v1/platform-apps/me', { apps: ['notebook'] }));
});

afterAll(async () => {
  const runUsers = await sql<{ id: string }[]>`SELECT id FROM users WHERE email LIKE ${`${PREFIX}%`}`;
  await purgeRows(sql, 'users', 'id', runUsers.map((row) => row.id));
  await purgeRows(sql, 'categories', 'slug', [`${PREFIX}category`]);
  await app.close();
  await sql.end();
});

describe('notebook', () => {
  it('builds a tree, moves pages and refuses cycles', async () => {
    const a = await newPage('a');
    const b = await newPage('b');
    const a1 = await newPage('a1', a.id);
    const a1x = await newPage('a1x', a1.id);
    expect([a.position, b.position, a1.position]).toEqual([0, 1, 0]);

    let pages = await tree(author);
    expect(childrenIds(pages, null)).toEqual([a.id, b.id]);
    expect(childrenIds(pages, a1.id)).toEqual([a1x.id]);

    await ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${b.id}/move`, { parentId: null, position: 0 }));
    await ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${a1x.id}/move`, { parentId: a.id, position: 0 }));
    pages = await tree(author);
    expect(childrenIds(pages, null)).toEqual([b.id, a.id]);
    expect(childrenIds(pages, a.id)).toEqual([a1x.id, a1.id]);

    const cycle = await api(author, 'PATCH', `/api/v1/notebook/pages/${a.id}/move`, { parentId: a1.id, position: 0 });
    expect(cycle.statusCode).toBe(400);
    expect((await api(author, 'PATCH', `/api/v1/notebook/pages/${a.id}/move`, { parentId: a.id, position: 0 })).statusCode).toBe(400);

    await ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${a.id}/archive`));
    expect((await tree(author)).map((p) => p.id)).toEqual([b.id]);
    expect((await api(author, 'POST', '/api/v1/notebook/pages', { title: 'x', parentId: a1.id })).statusCode).toBe(404);
  });

  it('restores what was archived together, where it was or at the top', async () => {
    type Archived = { id: string; inside: number; parent: { id: string } | null };
    const root = await newPage('r');
    const kid = await newPage('r-kid', root.id);
    const grandkid = await newPage('r-grandkid', kid.id);
    const alone = await newPage('r-alone', root.id);
    const archive = async (id: string) => ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${id}/archive`));
    const restore = (id: string, who = author) => api(who, 'PATCH', `/api/v1/notebook/pages/${id}/restore`);
    const mine = new Set([root.id, kid.id, grandkid.id, alone.id]);
    const archived = async () =>
      (await ok<Archived[]>(await api(author, 'GET', '/api/v1/notebook/archived')))
        .filter((p) => mine.has(p.id))
        .map((p) => [p.id, p.inside, p.parent?.id ?? null]);

    await archive(kid.id);
    expect(await archived()).toEqual([[kid.id, 1, root.id]]);
    expect((await restore(kid.id, intruder)).statusCode).toBe(404);
    expect(await ok(await api(intruder, 'GET', '/api/v1/notebook/archived'))).toEqual([]);

    await archive(root.id);
    expect(await archived()).toEqual([[root.id, 1, null], [kid.id, 1, null]]);

    // Its parent is still archived: it comes back at the top, with its own page inside.
    await ok(await restore(kid.id));
    let pages = await tree(author);
    expect(childrenIds(pages, null).at(-1)).toBe(kid.id);
    expect(childrenIds(pages, kid.id)).toEqual([grandkid.id]);

    await ok(await restore(root.id));
    pages = await tree(author);
    expect(childrenIds(pages, root.id)).toEqual([alone.id]);
    expect(await archived()).toEqual([]);
    expect((await restore(root.id)).statusCode).toBe(404);
  });

  it('deletes an archived page for good, with what was archived with it and nothing else', async () => {
    const root = await newPage('d');
    const kid = await newPage('d-kid', root.id);
    const apart = await newPage('d-apart', root.id);
    const apartKid = await newPage('d-apart-kid', apart.id);
    const other = await newPage('d-other');
    await ok(await api(author, 'PATCH', `/api/v1/documents/${root.id}`, { tags: ['segredo'] }));
    await ok(await api(author, 'PATCH', `/api/v1/documents/${other.id}`, {
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'pageLink', attrs: { pageId: root.id } }] }] },
    }));
    const archive = async (id: string) => ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${id}/archive`));
    const remove = (id: string, who = author) => api(who, 'DELETE', `/api/v1/notebook/pages/${id}`);
    const ids = [root.id, kid.id, apart.id, apartKid.id, other.id];
    const left = async () =>
      (await sql`select id from documents where id in ${sql(ids)}`).map((r) => r.id).sort();

    expect((await remove(root.id)).statusCode).toBe(404); // still in the notebook
    await archive(apart.id);
    await archive(root.id);
    expect((await remove(root.id, intruder)).statusCode).toBe(404);
    expect(await left()).toEqual([...ids].sort());

    await ok(await remove(root.id));
    expect(await left()).toEqual([apart.id, apartKid.id, other.id].sort());
    expect(await sql`select 1 from document_tags where document_id = ${root.id}`).toHaveLength(0);
    expect(await sql`select 1 from document_links where to_id = ${root.id}`).toHaveLength(0);
    expect((await remove(root.id)).statusCode).toBe(404);

    // Archived on its own before: still there, with its page, and it can come back.
    await ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${apart.id}/restore`));
    expect(childrenIds(await tree(author), apart.id)).toEqual([apartKid.id]);
  });

  it('keeps pages private: no publishing, no listing, no access for others', async () => {
    const page = await newPage('private');
    await ok(await api(author, 'PATCH', `/api/v1/documents/${page.id}`, {
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'segredo' }] }] },
    }));

    expect((await api(author, 'PATCH', `/api/v1/documents/${page.id}/publish`)).statusCode).toBe(400);
    expect((await api(author, 'PATCH', `/api/v1/documents/${page.id}`, { type: 'article' })).statusCode).toBe(400);
    expect((await api(author, 'POST', '/api/v1/documents', { title: 'x', type: 'page' })).statusCode).toBe(400);

    const mine = await ok<{ id: string }[]>(await api(author, 'GET', '/api/v1/documents/me?limit=100'));
    expect(mine.map((d) => d.id)).not.toContain(page.id);

    expect(await tree(intruder)).toEqual([]);
    expect((await api(intruder, 'GET', `/api/v1/documents/${page.id}`)).statusCode).toBe(404);
    expect((await api(intruder, 'PATCH', `/api/v1/notebook/pages/${page.id}/move`, { parentId: null, position: 0 })).statusCode).toBe(404);
    expect((await api(intruder, 'PATCH', `/api/v1/notebook/pages/${page.id}/archive`)).statusCode).toBe(404);
    expect((await api(intruder, 'POST', '/api/v1/notebook/pages', { title: 'x', parentId: page.id })).statusCode).toBe(404);
    expect((await api(null, 'GET', '/api/v1/notebook/tree')).statusCode).toBe(401);
  });

  it('files a passage of a published document at the end of a page', async () => {
    const doc = await ok<{ id: string; slug: string }>(
      await api(intruder, 'POST', '/api/v1/documents', {
        title: `${PREFIX}source`,
        type: 'article',
        categoryId,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'um trecho lido' }] }] },
      }),
    );
    const draft = await ok<{ id: string; slug: string }>(
      await api(intruder, 'POST', '/api/v1/documents', { title: `${PREFIX}draft`, type: 'article', categoryId }),
    );
    await ok(await api(intruder, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
    const page = await newPage('reading');
    await ok(await api(author, 'PATCH', `/api/v1/documents/${page.id}`, {
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'antes' }] }] },
    }));

    const quote = { exact: 'trecho', prefix: 'um ', suffix: ' lido' };
    const body = { username: intruder.username, slug: doc.slug, quote };
    expect((await api(author, 'POST', `/api/v1/notebook/pages/${page.id}/sources`, body)).statusCode).toBe(201);

    const saved = await ok<{ content: { content: { type: string; attrs?: Record<string, unknown> }[] } }>(
      await api(author, 'GET', `/api/v1/documents/${page.id}`),
    );
    expect(saved.content.content.map((n) => n.type)).toEqual(['paragraph', 'source']);
    expect(saved.content.content[1]!.attrs).toMatchObject({
      documentId: doc.id,
      username: intruder.username,
      slug: doc.slug,
      typeName: 'article',
      quote: 'trecho',
      prefix: 'um ',
      suffix: ' lido',
    });

    // Another tab saving over the version it opened is refused, so the source survives.
    const stale = await ok<{ updatedAt: string }>(await api(author, 'GET', `/api/v1/documents/${page.id}`));
    expect((await api(author, 'POST', `/api/v1/notebook/pages/${page.id}/sources`, body)).statusCode).toBe(201);
    const edit = { content: { type: 'doc', content: [] }, baseUpdatedAt: stale.updatedAt };
    expect((await api(author, 'PATCH', `/api/v1/documents/${page.id}`, edit)).statusCode).toBe(409);
    const current = await ok<{ updatedAt: string; content: { content: unknown[] } }>(await api(author, 'GET', `/api/v1/documents/${page.id}`));
    expect(current.content.content).toHaveLength(3);
    await ok(await api(author, 'PATCH', `/api/v1/documents/${page.id}`, { ...edit, baseUpdatedAt: current.updatedAt }));

    const draftBody = { username: intruder.username, slug: draft.slug, quote };
    expect((await api(author, 'POST', `/api/v1/notebook/pages/${page.id}/sources`, draftBody)).statusCode).toBe(404);
    expect((await api(intruder, 'POST', `/api/v1/notebook/pages/${page.id}/sources`, body)).statusCode).toBe(404);
    expect((await api(author, 'POST', `/api/v1/notebook/pages/${page.id}/sources`, { ...body, quote: { exact: ' ' } })).statusCode).toBe(400);
  });

  it('keeps links between pages in step with the body', async () => {
    const [a, b, c] = [await newPage('link-a'), await newPage('link-b'), await newPage('link-c')];
    const foreign = await ok<Page>(await api(intruder, 'POST', '/api/v1/notebook/pages', { title: `${PREFIX}foreign` }));
    const link = (pageId: string) => ({ type: 'pageLink', attrs: { pageId } });
    const save = async (id: string, ...content: object[]) =>
      ok(await api(author, 'PATCH', `/api/v1/documents/${id}`, { content: { type: 'doc', content: [{ type: 'blockquote', content: [{ type: 'paragraph', content }] }] } }));
    const links = async () => ok<{ from: string; to: string }[]>(await api(author, 'GET', '/api/v1/notebook/links'));
    const backlinks = async (id: string) => ok<{ id: string; excerpts: unknown[] }[]>(await api(author, 'GET', `/api/v1/notebook/pages/${id}/backlinks`));

    await save(a.id, { type: 'text', text: 'ver ' }, link(b.id), { type: 'text', text: ' e ' }, link(a.id), link(foreign.id), link('missing'));
    expect(await links()).toEqual([{ from: a.id, to: b.id }]);
    expect(await backlinks(b.id)).toEqual([
      { id: a.id, excerpts: [[{ text: 'ver ' }, { pageId: b.id }, { text: ' e ' }, { pageId: a.id }, { pageId: foreign.id }, { pageId: 'missing' }]] },
    ]);

    await save(a.id, link(c.id));
    expect(await backlinks(b.id)).toEqual([]);
    expect((await backlinks(c.id)).map((l) => l.id)).toEqual([a.id]);

    expect((await api(intruder, 'GET', `/api/v1/notebook/pages/${c.id}/backlinks`)).statusCode).toBe(404);
    expect(await ok(await api(intruder, 'GET', '/api/v1/notebook/links'))).toEqual([]);

    await ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${a.id}/archive`));
    expect(await links()).toEqual([]);
    expect(await backlinks(c.id)).toEqual([]);
  });

  it('gathers the notes taken while reading, and files one with its comment', async () => {
    const [category] = await db.select({ id: categories.id }).from(categories).limit(1);
    const doc = await ok<{ id: string; slug: string }>(
      await api(intruder, 'POST', '/api/v1/documents', {
        title: `${PREFIX}annotated`,
        type: 'article',
        categoryId: category!.id,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'um trecho lido' }] }] },
      }),
    );
    await ok(await api(intruder, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
    const anchor = { exact: 'trecho', prefix: 'um ', suffix: ' lido' };
    await ok(await api(author, 'POST', '/api/v1/annotations', { documentId: doc.id, anchor, text: 'primeira' }));
    await ok(await api(author, 'POST', '/api/v1/annotations', { documentId: doc.id, anchor, text: 'segunda' }));

    type Group = { documentId: string; document: { slug: string; username: string } | null; notes: { text: string }[] };
    const reading = async (who: Account) => ok<Group[]>(await api(who, 'GET', '/api/v1/notebook/reading'));
    const [group] = await reading(author);
    expect(group!.document).toMatchObject({ slug: doc.slug, username: intruder.username });
    expect(group!.notes.map((n) => n.text)).toEqual(['primeira', 'segunda']);
    expect(await reading(intruder)).toEqual([]);

    const page = await newPage('commented');
    const filed = { username: intruder.username, slug: doc.slug, quote: anchor, comment: 'linha um\n\nlinha dois' };
    expect((await api(author, 'POST', `/api/v1/notebook/pages/${page.id}/sources`, filed)).statusCode).toBe(201);
    const saved = await ok<{ content: { content: { type: string; content?: unknown[] }[] } }>(await api(author, 'GET', `/api/v1/documents/${page.id}`));
    expect(saved.content.content.map((n) => n.type)).toEqual(['source', 'note']);
    expect(saved.content.content[1]!.content).toHaveLength(2);

    // A new address: the id still finds it. A document out of reach gives nothing away, and the notes stay.
    await ok(await api(intruder, 'PATCH', `/api/v1/documents/${doc.id}`, { slug: `${PREFIX}moved` }));
    const where = () => api(author, 'GET', `/api/v1/notebook/documents/${doc.id}`);
    expect((await ok<{ slug: string }>(await where())).slug).toBe(`${PREFIX}moved`);
    await db.update(profiles).set({ isPrivate: true }).where(eq(profiles.username, intruder.username));
    expect((await where()).statusCode).toBe(404);
    const [closed] = await reading(author);
    expect(closed!.document).toBeNull();
    expect(closed!.notes).toHaveLength(2);
    await db.update(profiles).set({ isPrivate: false }).where(eq(profiles.username, intruder.username));
  });

  it('searches titles and text without minding accents, only in open pages of the author', async () => {
    const named = await newPage('Método zyx');
    const body = await newPage('corpo');
    await ok(await api(author, 'PATCH', `/api/v1/documents/${body.id}`, {
      content: { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Sobre o ' }, { type: 'text', marks: [{ type: 'bold' }], text: 'mét' }, { type: 'text', text: 'odo zyx, em negrito.' }] },
        { type: 'codeBlock', attrs: { output: 'saida-unica' }, content: [{ type: 'text', text: 'x' }] },
        { type: 'paragraph', content: [{ type: 'pageLink', attrs: { pageId: named.id } }] },
      ] },
    }));
    const search = async (who: Account, q: string) =>
      ok<{ id: string; excerpt: string | null }[]>(await api(who, 'GET', `/api/v1/notebook/search?q=${encodeURIComponent(q)}`));

    const hits = await search(author, 'METODO ZYX');
    expect(hits.map((h) => h.id)).toEqual([named.id, body.id]);
    expect(hits[0]!.excerpt).toBeNull();
    expect(hits[1]!.excerpt).toContain('Sobre o método zyx, em negrito.');
    expect((await search(author, 'saida-unica')).map((h) => h.id)).toEqual([body.id]);
    expect(await search(intruder, 'metodo zyx')).toEqual([]);
    expect((await api(author, 'GET', '/api/v1/notebook/search?q=a')).statusCode).toBe(400);

    await ok(await api(author, 'PATCH', `/api/v1/notebook/pages/${body.id}/archive`));
    expect((await search(author, 'metodo zyx')).map((h) => h.id)).toEqual([named.id]);
  });

  it('is an app: closed until activated, and turning it off keeps the pages', async () => {
    const newcomer = await createAccount('newcomer');
    for (const path of ['tree', 'search?q=ab', 'reading', 'links']) {
      const response = await api(newcomer, 'GET', `/api/v1/notebook/${path}`);
      expect(response.statusCode, path).toBe(403);
      expect(response.json().error.code).toBe('APP_NOT_ACTIVE');
    }
    expect((await api(newcomer, 'POST', '/api/v1/notebook/pages', { title: 'x' })).statusCode).toBe(403);

    const activate = () => api(newcomer, 'POST', '/api/v1/platform-apps/me', { apps: ['notebook'] });
    await ok(await activate());
    const page = await ok<Page>(await api(newcomer, 'POST', '/api/v1/notebook/pages', { title: 'minha' }));

    const [active] = await ok<{ id: string }[]>(await api(newcomer, 'GET', '/api/v1/platform-apps/me'));
    expect((await api(newcomer, 'DELETE', `/api/v1/platform-apps/me/${active!.id}`)).statusCode).toBeLessThan(300);
    expect((await api(newcomer, 'GET', '/api/v1/notebook/tree')).statusCode).toBe(403);

    await ok(await activate());
    expect((await tree(newcomer)).map((p) => p.id)).toEqual([page.id]);
  });
});
