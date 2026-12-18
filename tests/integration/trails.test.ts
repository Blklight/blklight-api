import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Trails (the dossier) end to end: an author files documents under tabs,
 * the public trail returns them with each document's type and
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
import { documents, documentTypes } from '../../src/features/documents/documents.schema';
import { categories } from '../../src/features/categories/categories.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `trl-${RUN_ID}-`;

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

describe('trails', () => {
  it('files chapters under sections and returns them in the public trail', async () => {
    const trail = await ok<{ id: string; slug: string; code: string | null }>(
      await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}trilha`, categoryId })
    );
    expect(trail.code).toBe('TRL-001');

    const base = await ok<{ id: string; position: number }>(
      await api(author, 'POST', `/api/v1/trails/${trail.id}/sections`, { title: 'Fundamentos', color: 'oklch(0.72 0.15 250)' })
    );
    const state = await ok<{ id: string; position: number }>(
      await api(author, 'POST', `/api/v1/trails/${trail.id}/sections`, { title: 'Estado', color: '#E59400' })
    );
    expect([base.position, state.position]).toEqual([1, 2]);

    const lesson = await publishedDoc('licao');
    const tutorial = await publishedDoc('tutorial', 'tutorial');
    const loose = await publishedDoc('solta');
    const first = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: lesson, sectionId: base.id })
    );
    const second = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: tutorial })
    );
    await ok(await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: loose }));
    await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/items/${second.id}`, { sectionId: state.id }));
    await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/sections/${state.id}`, { title: 'Estado e efeitos' }));
    await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/publish`));

    const full = await ok<{
      code: string;
      sections: { id: string; title: string; color: string | null }[];
      items: {
        id: string;
        sectionId: string | null;
        document: { typeName: string; author: { username: string }; publishedAt: string | null };
      }[];
    }>(await api(intruder, 'GET', `/api/v1/trails/${author.username}/${trail.slug}`));

    expect(full.code).toBe('TRL-001');
    const mine = await ok<{ id: string; itemCount: number }[]>(await api(author, 'GET', '/api/v1/trails/me'));
    expect(Array.isArray(mine)).toBe(true);
    expect(mine.find((m) => m.id === trail.id)?.itemCount).toBe(3);
    expect(full.sections.map((s) => s.title)).toEqual(['Fundamentos', 'Estado e efeitos']);
    expect(full.sections[0]!.color).toBe('oklch(0.72 0.15 250)');
    expect(full.items.map((c) => c.sectionId)).toEqual([base.id, state.id, null]);
    expect(full.items.map((c) => c.document.typeName)).toEqual(['article', 'tutorial', 'article']);
    expect(full.items[0]!.document.author.username).toBe(author.username);
    expect(full.items[0]!.document.publishedAt).toBeTruthy();

    // Deleting a section keeps its chapters, without a section.
    await ok(await api(author, 'DELETE', `/api/v1/trails/${trail.id}/sections/${base.id}`));
    const after = await ok<{ items: { id: string; sectionId: string | null }[] }>(
      await api(author, 'GET', `/api/v1/trails/${author.username}/${trail.slug}`)
    );
    expect(after.items.find((c) => c.id === first.id)?.sectionId).toBeNull();
  });

  it("rejects a section from another trail and colors that aren't plain", async () => {
    const a = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}a` }));
    const b = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}b` }));
    const other = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/trails/${b.id}/sections`, { title: 'B' }));
    const doc = await publishedDoc('cross');

    const cross = await api(author, 'POST', `/api/v1/trails/${a.id}/items`, { documentId: doc, sectionId: other.id });
    expect(cross.statusCode).toBe(400);

    for (const color of ['url(https://x.test/a.png)', 'var(--x)', 'red', 'oklch(1 1 1) url(x)']) {
      const bad = await api(author, 'POST', `/api/v1/trails/${a.id}/sections`, { title: 'X', color });
      expect(bad.statusCode, color).toBe(400);
    }
  });

  it("does not let another user add, edit or delete a trail's sections", async () => {
    const trail = await ok<{ id: string }>(await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}priv` }));
    const section = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/trails/${trail.id}/sections`, { title: 'Minha' })
    );
    const denied = [
      await api(intruder, 'POST', `/api/v1/trails/${trail.id}/sections`, { title: 'hijack' }),
      await api(intruder, 'PATCH', `/api/v1/trails/${trail.id}/sections/${section.id}`, { title: 'hijack' }),
      await api(intruder, 'DELETE', `/api/v1/trails/${trail.id}/sections/${section.id}`),
    ];
    for (const r of denied) expect([403, 404], r.body).toContain(r.statusCode);
  });

  it('reads a published trail without a session, and hides a private author\'s trail', async () => {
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
    const trail = await ok<{ id: string; slug: string }>(
      await api(owner, 'POST', '/api/v1/trails', { title: `${PREFIX}pub`, categoryId })
    );
    await ok(await api(owner, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: doc.id }));
    await ok(await api(owner, 'PATCH', `/api/v1/trails/${trail.id}/publish`));
    const url = `/api/v1/trails/${owner.username}/${trail.slug}`;

    const anonymous = await ok<{ items: { progress?: unknown }[]; progress?: unknown }>(await api(null, 'GET', url));
    expect(anonymous.items).toHaveLength(1);
    expect(anonymous.progress).toBeUndefined();
    expect(anonymous.items[0]!.progress).toBeUndefined();

    // Other trail routes still need a session.
    expect((await api(null, 'GET', '/api/v1/trails/me')).statusCode).toBe(401);
    expect((await api(null, 'POST', '/api/v1/trails', { title: 'x' })).statusCode).toBe(401);

    await ok(await api(owner, 'PATCH', '/api/v1/profiles/me', { isPrivate: true }));
    expect((await api(null, 'GET', url)).statusCode).toBe(404);
    expect((await api(intruder, 'GET', url)).statusCode).toBe(404);
    expect((await api(owner, 'GET', url)).statusCode).toBe(200);
  });

  it('edits a published trail: insert, swap, move and remove chapters, and the owner reads drafts', async () => {
    const trail = await ok<{ id: string; slug: string }>(
      await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}edit`, categoryId })
    );
    const draft = await ok<{ status: string; items: unknown[] }>(await api(author, 'GET', `/api/v1/trails/${trail.id}`));
    expect(draft).toMatchObject({ status: 'draft', items: [] });
    expect([403, 404]).toContain((await api(intruder, 'GET', `/api/v1/trails/${trail.id}`)).statusCode);

    const [d1, d2, d3, d4] = [await publishedDoc('e1'), await publishedDoc('e2'), await publishedDoc('e3'), await publishedDoc('e4')];
    const c1 = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: d1 }));
    const c2 = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: d2 }));
    await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/publish`));

    // Published: a reader stops on chapter 2.
    await ok(await api(intruder, 'PATCH', `/api/v1/trails/${trail.id}/progress/${c2.id}`));

    const order = async () =>
      (await ok<{ items: { id: string; position: number }[] }>(await api(author, 'GET', `/api/v1/trails/${trail.id}`)))
        .items.map((c) => [c.id, c.position]);

    const c3 = await ok<{ id: string }>(await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: d3, position: 1 }));
    expect(await order()).toEqual([[c3.id, 1], [c1.id, 2], [c2.id, 3]]);

    // A plain swap used to hit the (trail, position) unique constraint.
    await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/items/reorder`, { items: [c1.id, c3.id, c2.id] }));
    expect(await order()).toEqual([[c1.id, 1], [c3.id, 2], [c2.id, 3]]);
    const partial = await api(author, 'PATCH', `/api/v1/trails/${trail.id}/items/reorder`, { items: [c1.id] });
    expect(partial.statusCode).toBe(400);

    await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/items/${c2.id}`, { position: 1, introText: 'comece' }));
    expect(await order()).toEqual([[c2.id, 1], [c1.id, 2], [c3.id, 3]]);

    // Removing the chapter the reader stopped on keeps the trail readable for them.
    await ok(await api(author, 'DELETE', `/api/v1/trails/${trail.id}/items/${c2.id}`));
    expect(await order()).toEqual([[c1.id, 1], [c3.id, 2]]);
    const forReader = await ok<{ progress?: { lastItemId: string | null } }>(
      await api(intruder, 'GET', `/api/v1/trails/${author.username}/${trail.slug}`)
    );
    expect(forReader.progress?.lastItemId).toBeNull();

    await ok(await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId: d4 }));
    expect((await order()).map(([, p]) => p)).toEqual([1, 2, 3]);
  });

  it("lists an author's published trails for their shelf, and hides a private author's", async () => {
    const owner = await createAccount(`shelf${Math.random().toString(36).slice(2, 6)}`);
    const doc = await ok<{ id: string }>(
      await api(owner, 'POST', '/api/v1/documents', {
        title: `${PREFIX}sdoc`, type: 'article', categoryId,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
      })
    );
    await ok(await api(owner, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
    const published = await ok<{ id: string }>(await api(owner, 'POST', '/api/v1/trails', { title: `${PREFIX}shelf`, categoryId }));
    await ok(await api(owner, 'POST', `/api/v1/trails/${published.id}/sections`, { title: 'A', color: '#112233' }));
    await ok(await api(owner, 'POST', `/api/v1/trails/${published.id}/items`, { documentId: doc.id }));
    await ok(await api(owner, 'PATCH', `/api/v1/trails/${published.id}/publish`));
    await ok(await api(owner, 'POST', '/api/v1/trails', { title: `${PREFIX}draft-shelf` }));

    const shelf = await ok<{ author: { username: string }; trails: { id: string; code: string; itemCount: number; colors: string[] }[] }>(
      await api(null, 'GET', `/api/v1/trails?author=${owner.username}`)
    );
    expect(shelf.author.username).toBe(owner.username);
    expect(shelf.trails).toEqual([expect.objectContaining({ id: published.id, code: 'TRL-001', itemCount: 1, colors: ['#112233'] })]);
    expect(shelf.trails[0]).toMatchObject({ sections: [{ title: 'A', color: '#112233' }] });
    expect(shelf.trails[0]).not.toHaveProperty('progress');

    // A signed-in reader who opened the document sees their progress.
    const items = (await ok<{ items: { id: string }[] }>(await api(owner, 'GET', `/api/v1/trails/${published.id}`))).items;
    await ok(await api(intruder, 'PATCH', `/api/v1/trails/${published.id}/progress/${items[0]!.id}`));
    const mine = await ok<{ trails: { progress?: { read: number; lastSlug: string | null } }[] }>(
      await api(intruder, 'GET', `/api/v1/trails?author=${owner.username}`)
    );
    expect(mine.trails[0]!.progress).toEqual({ read: 1, lastSlug: expect.any(String) });

    await ok(await api(owner, 'PATCH', '/api/v1/profiles/me', { isPrivate: true }));
    expect((await api(null, 'GET', `/api/v1/trails?author=${owner.username}`)).statusCode).toBe(404);
    expect((await api(owner, 'GET', `/api/v1/trails?author=${owner.username}`)).statusCode).toBe(200);
  });

  it('numbers the trails per author, never repeats a number, and ignores a code sent by the client', async () => {
    const owner = await createAccount(`code${Math.random().toString(36).slice(2, 6)}`);
    type Created = { id: string; code: string };
    const create = async (extra = {}) =>
      ok<Created>(await api(owner, 'POST', '/api/v1/trails', { title: `${PREFIX}code`, ...extra }));
    const first = await create({ code: 'TRL-900' });
    expect(first.code).toBe('TRL-001');
    const last = await create();
    await ok(await api(owner, 'DELETE', `/api/v1/trails/${last.id}`));
    expect((await create()).code).toBe('TRL-003');

    const edited = await ok<Created>(await api(owner, 'PATCH', `/api/v1/trails/${first.id}`, { title: 'x', code: 'TRL-003' }));
    expect(edited.code).toBe('TRL-001');

    const together = await Promise.all([1, 2, 3].map((n) => create({ title: `${PREFIX}code-${n}` })));
    expect(together.map((t) => t.code).sort()).toEqual(['TRL-004', 'TRL-005', 'TRL-006']);
  });

  describe('planning with drafts', () => {
    type Own = { status: string; items: { id: string; stamp: string | null; document: { id: string; status?: string; title: string } }[] };
    const own = async (id: string) => ok<Own>(await api(author, 'GET', `/api/v1/trails/${id}`));
    const add = async (id: string, documentId: string, extra = {}) =>
      ok<{ id: string }>(await api(author, 'POST', `/api/v1/trails/${id}/items`, { documentId, ...extra }));
    const draftDoc = async (account: Account, title: string) =>
      (await ok<{ id: string }>(
        await api(account, 'POST', '/api/v1/documents', {
          title: `${PREFIX}${title}`,
          type: 'article',
          categoryId,
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
        })
      )).id;
    const newTrail = async (title: string) =>
      ok<{ id: string; slug: string }>(await api(author, 'POST', '/api/v1/trails', { title: `${PREFIX}${title}`, categoryId }));

    it('shows a draft to the author only, until it is published', async () => {
      const trail = await newTrail('plan');
      const draft = await draftDoc(author, 'segredo');
      await add(trail.id, draft, { stamp: 'required' });

      const early = await api(author, 'PATCH', `/api/v1/trails/${trail.id}/publish`);
      expect(early.statusCode).toBe(400);

      await add(trail.id, await publishedDoc('pronto'));
      await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/publish`));
      expect((await own(trail.id)).items.map((i) => i.document.status)).toEqual(['draft', 'published']);

      const url = `/api/v1/trails/${author.username}/${trail.slug}`;
      for (const viewer of [author, intruder, null]) {
        const response = await api(viewer, 'GET', url);
        expect(response.body).not.toContain('segredo');
        expect((await ok<Own>(response)).items).toHaveLength(1);
      }

      await ok(await api(author, 'PATCH', `/api/v1/documents/${draft}/publish`));
      const open = await ok<Own>(await api(null, 'GET', url));
      expect(open.items.map((i) => i.stamp)).toEqual(['required', null]);
      expect(open.items[0]!.document).not.toHaveProperty('status');
    });

    it("refuses someone else's draft, and types that are never published", async () => {
      const trail = await newTrail('alheio');
      const contract = await draftDoc(author, 'contrato');
      const [type] = await db.select({ id: documentTypes.id }).from(documentTypes).where(eq(documentTypes.name, 'contract')).limit(1);
      await db.update(documents).set({ typeId: type!.id }).where(eq(documents.id, contract));
      for (const documentId of [await draftDoc(intruder, 'alheio'), contract]) {
        const response = await api(author, 'POST', `/api/v1/trails/${trail.id}/items`, { documentId });
        expect(response.statusCode).toBe(400);
      }
    });

    it('reorders with an unpublished and a deleted document in the trail', async () => {
      const trail = await newTrail('ordem');
      const docs = [await publishedDoc('o1'), await publishedDoc('o2'), await publishedDoc('o3')];
      const [a, b, c] = [await add(trail.id, docs[0]!), await add(trail.id, docs[1]!), await add(trail.id, docs[2]!)];
      await db.update(documents).set({ status: 'draft' }).where(eq(documents.id, docs[1]!));
      await ok(await api(author, 'DELETE', `/api/v1/documents/${docs[0]}`));
      expect((await own(trail.id)).items.map((i) => i.id)).toEqual([b!.id, c!.id]);

      const order = (items: string[]) => api(author, 'PATCH', `/api/v1/trails/${trail.id}/items/reorder`, { items });
      await ok(await order([c!.id, b!.id]));
      expect((await own(trail.id)).items.map((i) => i.id)).toEqual([c!.id, b!.id]);
      expect((await order([c!.id, b!.id, a!.id])).statusCode).toBe(400);
    });

    it('unpublishes, keeps the reader\'s progress, and publishes again', async () => {
      const trail = await newTrail('volta');
      const item = await add(trail.id, await publishedDoc('v1'));
      const unpublish = (account: Account) => api(account, 'PATCH', `/api/v1/trails/${trail.id}/unpublish`);
      expect((await unpublish(author)).statusCode).toBe(400);
      await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/publish`));
      await ok(await api(intruder, 'PATCH', `/api/v1/trails/${trail.id}/progress/${item.id}`));
      expect((await unpublish(intruder)).statusCode).toBe(404);

      await ok(await unpublish(author));
      const url = `/api/v1/trails/${author.username}/${trail.slug}`;
      expect((await api(intruder, 'GET', url)).statusCode).toBe(404);
      await ok(await api(author, 'PATCH', `/api/v1/trails/${trail.id}/publish`));
      const read = await ok<{ items: { progress?: { isRead: boolean } }[] }>(await api(intruder, 'GET', url));
      expect(read.items[0]!.progress?.isRead).toBe(true);
    });

    it('sets and clears a sticker from the list, and refuses any other', async () => {
      const trail = await newTrail('selo');
      const item = await add(trail.id, await publishedDoc('s1'));
      const stamp = (value: unknown) => api(author, 'PATCH', `/api/v1/trails/${trail.id}/items/${item.id}`, { stamp: value });
      await ok(await stamp('deliver'));
      expect((await own(trail.id)).items[0]!.stamp).toBe('deliver');
      expect((await stamp('Lido')).statusCode).toBe(400);
      await ok(await stamp(null));
      expect((await own(trail.id)).items[0]!.stamp).toBeNull();
    });

    it('finds my documents by title', async () => {
      const id = await draftDoc(author, 'Agulha no palheiro');
      const found = await ok<{ id: string }[]>(await api(author, 'GET', '/api/v1/documents/me?q=AGULHA'));
      expect(found.map((d) => d.id)).toEqual([id]);
    });
  });
});
