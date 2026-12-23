import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { config } from 'dotenv';

config({ path: '.env.development', override: true });
const SQL_URL = process.env.DATABASE_URL ?? '';

/**
 * Graded tutorials and the passport: grading, the wait between attempts, what
 * is hidden from whom. Runs against the dev database through app.inject; fixtures carry a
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
import { percentOf, retryAt } from '../../src/features/assessments/grading';
import { purgeRows } from './helpers/purge';

const sql = postgres(SQL_URL, { max: 1 });
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `asm-${RUN_ID}-`;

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

function api(account: Account | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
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

const LEVELS = ['beginner', 'beginner', 'intermediate', 'intermediate', 'advanced'] as const;
const quiz = (n: number, level: string, topic?: string) => ({
  type: 'quiz',
  level,
  data: {
    question: `Q${n}?`,
    options: ['certa', 'errada', 'outra'],
    correctIndex: 0,
    explanations: ['SECRET right', 'why wrong', 'why other'],
    topic,
  },
});

interface Entry {
  documentId: string;
  title: string;
  slug: string | null;
  percent: number;
  attempts: number;
  questions: { right: number; total: number };
  own: {
    isPublic: boolean;
    byLevel: { level: string; right: number; total: number }[];
    improve: { topic: string | null; questions: { question: string; explanation: string | null }[] }[];
    retryAt: string | null;
  } | null;
}
interface Status {
  isAuthor: boolean;
  questions: number;
  retryAt: string | null;
  result: Entry | null;
}

async function tutorial(title: string, { questions = 5, graded = true, publish = true } = {}) {
  const doc = await ok<{ id: string }>(
    await api(author, 'POST', '/api/v1/documents', {
      title: `${PREFIX}${title}`,
      type: 'tutorial',
      categoryId,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] },
    })
  );
  const ids: string[] = [];
  for (let n = 0; n < questions; n++) {
    const topic = n === 1 || n === 4 ? 'Efeitos' : undefined;
    const { id } = await ok<{ id: string }>(
      await api(author, 'POST', `/api/v1/documents/${doc.id}/exercises`, quiz(n, LEVELS[n]!, topic))
    );
    ids.push(id);
  }
  if (graded) await ok(await grade(author, doc.id, true));
  if (publish) await ok(await api(author, 'PATCH', `/api/v1/documents/${doc.id}/publish`));
  return { id: doc.id, ids };
}
const grade = (account: Account, id: string, enabled: boolean) =>
  api(account, 'PUT', `/api/v1/documents/${id}/assessment`, { enabled });
const handIn = (account: Account | null, id: string, ids: string[], picks: (string | null)[]) =>
  api(account, 'POST', `/api/v1/documents/${id}/assessment/attempts`, {
    answers: ids.map((exerciseId, i) => ({ exerciseId, answer: picks[i] ?? null })),
  });
const RIGHT = Array<string>(5).fill('certa');
const passport = async (viewer: Account | null, of: Account) =>
  ok<Entry[]>(await api(viewer, 'GET', `/api/v1/profiles/${of.username}/passport`));
/** Moves every hand-in back in time, as if the days had gone by. */
const daysGoBy = (id: string, days: number) => sql`
  UPDATE assessment_results SET attempts = (
    SELECT jsonb_agg(a || jsonb_build_object('submittedAt',
      to_char((a->>'submittedAt')::timestamptz AT TIME ZONE 'UTC' - make_interval(days => ${days}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY i)
    FROM jsonb_array_elements(attempts) WITH ORDINALITY AS t(a, i)
  ) WHERE document_id = ${id}`;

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

describe('grading', () => {
  const answers = (...right: boolean[]) => right.map((isCorrect, i) => ({ isCorrect, level: LEVELS[i]! }));

  it('weighs questions by level and never rounds a mistake up to 100', () => {
    expect(percentOf(answers(true, true, true, true, true))).toBe(100);
    expect(percentOf(answers(true, true, true, true, false))).toBe(66);
    expect(percentOf(answers(false, true, true, true, true))).toBe(88);
    expect(percentOf([])).toBe(0);
    const many = Array.from({ length: 300 }, (_, i) => ({ isCorrect: i > 0, level: 'advanced' as const }));
    expect(percentOf(many)).toBe(99);
  });

  it('lets someone retry after exactly seven days', () => {
    const at = '2026-12-01T10:00:00.000Z';
    expect(retryAt(undefined)).toBeNull();
    expect(retryAt(at, new Date('2026-12-08T09:59:59.999Z'))?.toISOString()).toBe('2026-12-08T10:00:00.000Z');
    expect(retryAt(at, new Date('2026-12-08T10:00:00.000Z'))).toBeNull();
  });
});

describe('graded tutorials', () => {
  it('grades everything at once and tells what to improve, never the right answer', async () => {
    const { id, ids } = await tutorial('nota');
    const response = await handIn(reader, id, ids, ['certa', 'errada', 'certa', 'certa', null]);
    expect(response.body).not.toContain('SECRET');
    const status = await ok<Status & { attempt: { percent: number } }>(response);

    expect(status.attempt.percent).toBe(55);
    expect(status.retryAt).not.toBeNull();
    expect(status.result).toMatchObject({ percent: 55, attempts: 1, questions: { right: 3, total: 5 } });
    expect(status.result!.own!.byLevel).toEqual([
      { level: 'beginner', right: 1, total: 2 },
      { level: 'intermediate', right: 2, total: 2 },
      { level: 'advanced', right: 0, total: 1 },
    ]);
    expect(status.result!.own!.improve).toEqual([
      {
        topic: 'Efeitos',
        questions: [
          { question: 'Q1?', explanation: 'why wrong' },
          { question: 'Q4?', explanation: null },
        ],
      },
    ]);
  });

  it('gives no answers away and takes none one by one', async () => {
    const { id, ids } = await tutorial('gabarito');
    await ok(await handIn(reader, id, ids, RIGHT));
    const list = await api(reader, 'GET', `/api/v1/documents/${id}/exercises`);
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain('correctIndex');
    expect(list.body).not.toContain('SECRET');
    expect((await api(reader, 'POST', `/api/v1/exercises/${ids[0]}/submit`, { type: 'quiz', answerIndex: 0 })).statusCode).toBe(400);
    expect((await api(author, 'GET', `/api/v1/documents/${id}/exercises`)).body).toContain('correctIndex');
  });

  it('waits between attempts, keeps the best grade and counts two hand-ins at once as one', async () => {
    const { id, ids } = await tutorial('prazo');
    const both = await Promise.all([handIn(reader, id, ids, RIGHT), handIn(reader, id, ids, RIGHT)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await handIn(reader, id, ids, RIGHT)).statusCode).toBe(409);

    await daysGoBy(id, 8);
    // Answered in the order the text gives them: what to improve comes in that order too.
    const backwards = await ok<Status>(await handIn(other, id, [...ids].reverse(), []));
    expect(backwards.result!.own!.improve.flatMap((i) => i.questions.map((q) => q.question))).toEqual([
      'Q4?', 'Q1?', 'Q3?', 'Q2?', 'Q0?',
    ]);
    expect((await ok<Status>(await api(reader, 'GET', `/api/v1/documents/${id}/assessment`))).retryAt).toBeNull();
    const second = await ok<Status & { attempt: { percent: number } }>(await handIn(reader, id, ids, []));
    expect(second.attempt.percent).toBe(0);
    expect(second.result).toMatchObject({ percent: 100, attempts: 2 });
    expect(second.retryAt).not.toBeNull();
  });

  it('refuses the author, visitors, drafts, short ones and questions that changed', async () => {
    const { id, ids } = await tutorial('recusas');
    expect((await handIn(author, id, ids, RIGHT)).statusCode).toBe(403);
    expect((await handIn(null, id, ids, RIGHT)).statusCode).toBe(401);
    expect((await handIn(reader, id, ids.slice(1), RIGHT)).statusCode).toBe(409);
    expect((await handIn(reader, id, [...ids.slice(1), ids[1]!], RIGHT)).statusCode).toBe(409);
    expect((await handIn(reader, id, ids, ['gone', ...RIGHT.slice(1)])).statusCode).toBe(409);
    expect((await ok<Status>(await api(reader, 'GET', `/api/v1/documents/${id}/assessment`))).result).toBeNull();

    const draft = await tutorial('rascunho', { publish: false });
    expect((await handIn(reader, draft.id, draft.ids, RIGHT)).statusCode).toBe(404);
    const short = await tutorial('curta', { questions: 4 });
    expect((await handIn(reader, short.id, short.ids, RIGHT)).statusCode).toBe(400);
    const practice = await tutorial('treino', { graded: false });
    expect((await handIn(reader, practice.id, practice.ids, RIGHT)).statusCode).toBe(404);
  });

  it('is set by the author of a tutorial, until someone answers', async () => {
    const { id, ids } = await tutorial('chave', { graded: false });
    expect((await grade(reader, id, true)).statusCode).toBe(403);
    await ok(await api(author, 'POST', `/api/v1/exercises/${ids[0]}/submit`, { type: 'quiz', answerIndex: 0 }));
    await ok(await grade(author, id, true));
    await ok(await grade(author, id, false));
    await ok(await api(reader, 'POST', `/api/v1/exercises/${ids[0]}/submit`, { type: 'quiz', answerIndex: 1 }));
    expect((await grade(author, id, true)).statusCode).toBe(409);

    const graded = await tutorial('dada');
    await ok(await handIn(reader, graded.id, graded.ids, RIGHT));
    expect((await grade(author, graded.id, false)).statusCode).toBe(409);

    const article = await ok<{ id: string }>(
      await api(author, 'POST', '/api/v1/documents', { title: `${PREFIX}artigo`, type: 'article', categoryId, content: {} })
    );
    expect((await grade(author, article.id, true)).statusCode).toBe(400);
  });

  it('is told apart in the document and on the cards', async () => {
    const { id } = await tutorial('etiqueta');
    await ok(
      await api(author, 'POST', `/api/v1/documents/${id}/exercises`, { type: 'practice', data: { prompt: 'Monte' } })
    );
    const mine = await ok<{ isAssessment: boolean; slug: string }>(await api(author, 'GET', `/api/v1/documents/${id}`));
    expect(mine.isAssessment).toBe(true);
    const full = await ok<{ isAssessment: boolean; exercises: { type: string }[] }>(
      await api(null, 'GET', `/api/v1/documents/${author.username}/${mine.slug}`)
    );
    expect(full.isAssessment).toBe(true);
    expect(full.exercises.map((e) => e.type)).toEqual(Array(5).fill('quiz'));
    expect((await ok<Status>(await api(author, 'GET', `/api/v1/documents/${id}/assessment`))).isAuthor).toBe(true);
    const feed = await ok<{ items: { id: string; isAssessment: boolean }[] }>(
      await api(null, 'GET', `/api/v1/documents?author=${author.username}&limit=50`)
    );
    expect(feed.items.find((d) => d.id === id)?.isAssessment).toBe(true);
  });
});

describe('passport', () => {
  it('keeps to its owner until an entry is made public, and even then hides the mistakes', async () => {
    const { id, ids } = await tutorial('passaporte');
    await ok(await handIn(other, id, ids, ['errada', ...RIGHT.slice(1)]));
    expect(await passport(null, other)).toEqual([]);
    expect(await passport(reader, other)).toEqual([]);
    expect((await passport(other, other))[0]).toMatchObject({ documentId: id, own: { isPublic: false } });

    expect((await api(reader, 'PATCH', `/api/v1/passport/${id}`, { isPublic: true })).statusCode).toBe(404);
    await ok(await api(other, 'PATCH', `/api/v1/passport/${id}`, { isPublic: true }));
    const seen = await api(null, 'GET', `/api/v1/profiles/${other.username}/passport`);
    expect(seen.body).not.toContain('Q0?');
    expect((await ok<Entry[]>(seen))[0]).toMatchObject({ percent: 88, own: null });

    await sql`UPDATE profiles SET is_private = true WHERE username = ${other.username}`;
    expect(await passport(null, other)).toEqual([]);
    expect((await passport(other, other)).map((e) => e.documentId)).toContain(id);
    await sql`UPDATE profiles SET is_private = false WHERE username = ${other.username}`;
  });

  it('survives edits and the tutorial itself, for its owner', async () => {
    const { id, ids } = await tutorial('sobrevive');
    await ok(await handIn(other, id, ids, ['errada', ...RIGHT.slice(1)]));
    await ok(await api(other, 'PATCH', `/api/v1/passport/${id}`, { isPublic: true }));
    await ok(
      await api(author, 'PATCH', `/api/v1/exercises/${ids[0]}`, { type: 'quiz', data: { question: 'Reescrita?' } })
    );
    await ok(await api(author, 'DELETE', `/api/v1/exercises/${ids[1]}`));
    const find = async (viewer: Account | null) => (await passport(viewer, other)).find((e) => e.documentId === id);
    expect((await find(other))!.own!.improve[0]!.questions[0]!.question).toBe('Q0?');
    expect((await find(other))!.questions.total).toBe(5);

    await sql`UPDATE documents SET deleted_at = now() WHERE id = ${id}`;
    expect(await find(null)).toBeUndefined();
    expect(await find(other)).toMatchObject({ title: `${PREFIX}sobrevive`, slug: null, percent: 88 });
  });

  it('answers 401 to a broken session and 404 to nobody', async () => {
    expect((await api({ username: '', token: 'x' }, 'GET', `/api/v1/profiles/${other.username}/passport`)).statusCode).toBe(401);
    expect((await api(null, 'GET', `/api/v1/profiles/${PREFIX}ninguem/passport`)).statusCode).toBe(404);
  });
});
