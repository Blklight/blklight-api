import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Tutorial exercises end to end: who sees the answers, what counts as solved,
 * the order and deletion. Runs against the dev database through app.inject;
 * fixtures carry a per-run prefix and are purged after.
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
import { documents, documentTypes } from '../../src/features/documents/documents.schema';
import { categories } from '../../src/features/categories/categories.schema';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `tex-${RUN_ID}-`;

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


interface Exercise {
  id: string;
  type: string;
  level: string;
  solved?: boolean;
  data: Record<string, unknown>;
}

const QUIZ = {
  type: 'quiz',
  level: 'intermediate',
  data: { question: 'Qual?', options: ['a', 'b'], correctIndex: 1, explanations: ['porque não', 'porque sim'], code: null },
};
const PRACTICE = {
  type: 'practice',
  data: { prompt: 'Faça', code: { language: null, text: 'x' }, result: null, resultImageUrl: null },
};

const add = async (documentId: string, body: unknown) =>
  ok<Exercise>(await api(author, 'POST', `/api/v1/documents/${documentId}/exercises`, body));
const list = async (account: Account, documentId: string) =>
  ok<Exercise[]>(await api(account, 'GET', `/api/v1/documents/${documentId}/exercises`));
const submit = (account: Account, id: string, body: unknown) =>
  api(account, 'POST', `/api/v1/exercises/${id}/submit`, body);

describe('tutorial exercises', () => {
  it('gives the answers to the author only and keeps what each reader solved', async () => {
    const doc = await publishedDoc('respostas', 'tutorial');
    const quiz = await add(doc, QUIZ);
    const practice = await add(doc, PRACTICE);
    expect(quiz.data).toEqual(QUIZ.data);
    expect(practice).toMatchObject({ level: 'beginner', data: PRACTICE.data });

    expect((await list(author, doc))[0]).toMatchObject({ solved: false, data: { correctIndex: 1 } });
    const seen = await list(intruder, doc);
    expect(seen.map((e) => [e.id, e.level, e.solved])).toEqual([
      [quiz.id, 'intermediate', false],
      [practice.id, 'beginner', false],
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/correctIndex|explanations/);

    // The sandbox switch is off in this suite: it must not stop quizzes and practices.
    const wrong = await ok(await submit(intruder, quiz.id, { type: 'quiz', answerIndex: 0 }));
    expect(wrong).toEqual({ isCorrect: false, attemptsCount: 1, explanation: 'porque não' });
    expect((await submit(intruder, quiz.id, { type: 'quiz', answerIndex: 2 })).statusCode).toBe(400);
    expect((await list(intruder, doc))[0]!.solved).toBe(false);
    expect(await ok(await submit(intruder, quiz.id, { type: 'quiz', answerIndex: 1 }))).toEqual({
      isCorrect: true,
      attemptsCount: 2,
      explanation: 'porque sim',
    });
    await ok(await submit(intruder, quiz.id, { type: 'quiz', answerIndex: 0 }));
    await ok(await submit(intruder, practice.id, { type: 'practice' }));
    expect((await list(intruder, doc)).map((e) => e.solved)).toEqual([true, true]);
    expect((await list(author, doc)).map((e) => e.solved)).toEqual([false, false]);
    // What a reader solved comes back with its answer, to be read again.
    expect((await list(intruder, doc))[0]!.data).toEqual(QUIZ.data);

    const [row] = await sql<{ slug: string }[]>`SELECT slug FROM documents WHERE id = ${doc}`;
    const url = `/api/v1/documents/${author.username}/${row!.slug}`;
    for (const reader of [null, author]) {
      const page = await api(reader, 'GET', url);
      expect((await ok<{ exercises: Exercise[] }>(page)).exercises).toHaveLength(2);
      expect(page.body).not.toMatch(/correctIndex|explanations/);
    }
  });

  it('hides exercises of drafts and of private authors, answers included', async () => {
    const draft = await ok<{ id: string }>(
      await api(author, 'POST', '/api/v1/documents', { title: `${PREFIX}rascunho`, type: 'tutorial' })
    );
    const doc = await publishedDoc('privado', 'tutorial');
    const inDraft = await add(draft.id, PRACTICE);
    const inPrivate = await add(doc, PRACTICE);
    expect((await api(intruder, 'GET', `/api/v1/documents/${draft.id}/exercises`)).statusCode).toBe(404);
    expect((await submit(intruder, inDraft.id, { type: 'practice' })).statusCode).toBe(404);
    expect((await submit(author, inDraft.id, { type: 'practice' })).statusCode).toBe(200);

    await sql`UPDATE profiles SET is_private = true WHERE username = ${author.username}`;
    try {
      expect((await api(intruder, 'GET', `/api/v1/documents/${doc}/exercises`)).statusCode).toBe(404);
      expect((await submit(intruder, inPrivate.id, { type: 'practice' })).statusCode).toBe(404);
    } finally {
      await sql`UPDATE profiles SET is_private = false WHERE username = ${author.username}`;
    }
  });

  it('rejects what does not make a valid exercise, also after an edit', async () => {
    const doc = await publishedDoc('validacao', 'tutorial');
    const bad = [
      { ...QUIZ, data: { ...QUIZ.data, correctIndex: 2 } },
      { ...QUIZ, data: { ...QUIZ.data, explanations: ['só uma', ''] } },
      { ...QUIZ, data: { ...QUIZ.data, options: ['a', 'b', 'c'] } },
      { ...PRACTICE, data: { ...PRACTICE.data, resultImageUrl: 'javascript:alert(1)' } },
      { ...PRACTICE, level: 'impossible' },
    ];
    for (const body of bad) {
      expect((await api(author, 'POST', `/api/v1/documents/${doc}/exercises`, body)).statusCode).toBe(400);
    }

    const quiz = await add(doc, { ...QUIZ, data: { ...QUIZ.data, code: { language: null, text: 'x' } } });
    const patch = (body: unknown) => api(author, 'PATCH', `/api/v1/exercises/${quiz.id}`, body);
    expect((await patch({ type: 'quiz', data: { correctIndex: 5 } })).statusCode).toBe(400);
    expect((await patch(PRACTICE)).statusCode).toBe(400);
    expect((await submit(intruder, quiz.id, { type: 'practice' })).statusCode).toBe(400);

    const edited = await ok<Exercise>(await patch({ type: 'quiz', level: 'advanced', data: { code: null } }));
    expect(edited).toMatchObject({ level: 'advanced', data: { question: 'Qual?', code: null, correctIndex: 1 } });
    const kept = await ok<Exercise>(await patch({ type: 'quiz', data: { question: 'Outra?' } }));
    expect(kept.level).toBe('advanced');
  });

  it('reorders only a complete list, by its author, and adds at the end', async () => {
    const doc = await publishedDoc('ordem', 'tutorial');
    const ids = [(await add(doc, QUIZ)).id, (await add(doc, PRACTICE)).id, (await add(doc, QUIZ)).id];
    const url = `/api/v1/documents/${doc}/exercises/reorder`;
    const order = [ids[2], ids[0], ids[1]];
    expect((await api(intruder, 'PATCH', url, { ids: order })).statusCode).toBe(403);
    for (const wrong of [ids.slice(1), [ids[0], ids[0], ids[1]], [...ids, 'x']]) {
      expect((await api(author, 'PATCH', url, { ids: wrong })).statusCode).toBe(400);
    }
    await ok(await api(author, 'PATCH', url, { ids: order }));
    const last = await add(doc, PRACTICE);
    expect((await list(intruder, doc)).map((e) => e.id)).toEqual([...order, last.id]);
  });

  it('deletes an exercise that was already answered, with its answers', async () => {
    const doc = await publishedDoc('excluir', 'tutorial');
    const { id } = await add(doc, PRACTICE);
    await ok(await submit(intruder, id, { type: 'practice' }));
    await ok(await api(author, 'DELETE', `/api/v1/exercises/${id}`));
    expect(await sql`SELECT id FROM exercise_submissions WHERE exercise_id = ${id}`).toHaveLength(0);
    expect(await list(author, doc)).toEqual([]);
  });

  it('unmarks only the practice of whoever asks', async () => {
    const doc = await publishedDoc('desmarcar', 'tutorial');
    const practice = await add(doc, PRACTICE);
    const quiz = await add(doc, QUIZ);
    const clear = (account: Account | null, id: string) =>
      api(account, 'DELETE', `/api/v1/exercises/${id}/submission`);
    await ok(await submit(intruder, practice.id, { type: 'practice' }));
    await ok(await submit(author, practice.id, { type: 'practice' }));
    await ok(await submit(intruder, quiz.id, { type: 'quiz', answerIndex: 1 }));

    expect((await clear(null, practice.id)).statusCode).toBe(401);
    await ok(await clear(intruder, practice.id));
    await ok(await clear(intruder, practice.id));
    expect((await clear(intruder, quiz.id)).statusCode).toBe(400);
    expect((await clear(intruder, 'x')).statusCode).toBe(404);
    expect((await list(intruder, doc)).map((e) => e.solved)).toEqual([false, true]);
    expect((await list(author, doc)).map((e) => e.solved)).toEqual([true, false]);

    const draft = await ok<{ id: string }>(
      await api(author, 'POST', '/api/v1/documents', { title: `${PREFIX}rascunho dois`, type: 'tutorial' })
    );
    const inDraft = await add(draft.id, PRACTICE);
    expect((await clear(intruder, inDraft.id)).statusCode).toBe(404);
  });

  it("puts the exercises' levels on every kind of card", async () => {
    const doc = await publishedDoc('niveis', 'tutorial');
    const plain = await publishedDoc('sem exercicios');
    await add(doc, QUIZ);
    await add(doc, QUIZ);
    await add(doc, PRACTICE);
    for (const id of [doc, plain]) await ok(await api(intruder, 'POST', `/api/v1/documents/${id}/bookmark`));
    await ok(await api(intruder, 'POST', `/api/v1/profiles/${author.username}/follow`));

    const urls = [
      `/api/v1/documents?author=${author.username}&limit=50`,
      `/api/v1/profiles/${author.username}/documents?limit=50`,
      '/api/v1/bookmarks/me',
      '/api/v1/feed/following?limit=50',
    ];
    for (const url of urls) {
      const { items } = await ok<{ items: { id: string; exerciseLevels: string[] }[] }>(await api(intruder, 'GET', url));
      const levels = (id: string) => items.find((item) => item.id === id)?.exerciseLevels.sort();
      expect(levels(doc), url).toEqual(['beginner', 'intermediate']);
      expect(levels(plain), url).toEqual([]);
    }
  });
});
