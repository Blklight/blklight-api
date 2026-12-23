import { and, asc, count, desc, eq, isNull, ne } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import { documents, documentTypes } from '../documents/documents.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { profiles } from '../profiles/profiles.schema';
import { users } from '../auth/auth.schema';
import {
  EXERCISE_LEVELS,
  exerciseSubmissions,
  tutorialExercises,
  type ExerciseLevel,
} from '../tutorial-exercises/tutorial-exercises.schema';
import { readableBy } from '../tutorial-exercises/tutorial-exercises.service';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { matchUsername } from '../../utils/username';
import { assessmentResults, type Attempt, type GradedAnswer } from './assessments.schema';
import type { SubmitAttemptInput } from './assessments.zod';
import { MIN_QUESTIONS, percentOf, retryAt } from './grading';

/** One graded tutorial, by its best attempt. */
export interface PassportEntry {
  documentId: string;
  title: string;
  abstract: string | null;
  publishedAt: Date | null;
  author: { username: string; displayName: string | null } | null;
  /** Null when the tutorial can no longer be read by who is looking. */
  slug: string | null;
  percent: number;
  submittedAt: string;
  attempts: number;
  levels: ExerciseLevel[];
  questions: { right: number; total: number };
  /** Only for the person graded. */
  own: {
    isPublic: boolean;
    byLevel: { level: ExerciseLevel; right: number; total: number }[];
    improve: { topic: string | null; questions: { question: string; explanation: string | null }[] }[];
    retryAt: Date | null;
  } | null;
}

export interface AssessmentStatus {
  isAuthor: boolean;
  questions: number;
  minQuestions: number;
  retryAt: Date | null;
  result: PassportEntry | null;
}

const tally = (answers: GradedAnswer[]) => ({
  right: answers.filter((a) => a.isCorrect).length,
  total: answers.length,
});

/** What was missed, by subject in the order of the questions. */
function improvements(answers: GradedAnswer[]) {
  const subjects = new Map<string | null, { question: string; explanation: string | null }[]>();
  for (const { topic, question, explanation, isCorrect } of answers) {
    if (isCorrect) continue;
    subjects.set(topic, [...(subjects.get(topic) ?? []), { question, explanation }]);
  }
  return [...subjects].map(([topic, questions]) => ({ topic, questions }));
}

/** On a tie, the latest. */
const bestOf = (attempts: Attempt[]): Attempt | undefined =>
  attempts.reduce<Attempt | undefined>((best, a) => (!best || a.percent >= best.percent ? a : best), undefined);

async function tutorialOf(documentId: string) {
  const [doc] = await db
    .select({
      authorId: documents.authorId,
      status: documents.status,
      title: documents.title,
      isAssessment: documents.isAssessment,
      typeName: documentTypes.name,
    })
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .where(and(eq(documents.id, documentId), isNull(documents.deletedAt)))
    .limit(1);
  return doc;
}

const questionsOf = (documentId: string) =>
  db
    .select()
    .from(tutorialExercises)
    .where(and(eq(tutorialExercises.documentId, documentId), eq(tutorialExercises.type, 'quiz')))
    .orderBy(asc(tutorialExercises.position), asc(tutorialExercises.createdAt));

/**
 * Turn a tutorial into a graded one, or back into practice.
 * @param authorId - The profile asking
 * @param documentId - The tutorial
 * @param enabled - Whether its questions are worth a grade
 * @throws NotFoundError if the document does not exist
 * @throws ForbiddenError if the profile is not its author
 * @throws ValidationError if it is not a tutorial
 * @throws ConflictError once a reader has answered it: who practiced saw the answers, and grades given must stand
 */
export async function setAssessment(authorId: string, documentId: string, enabled: boolean): Promise<void> {
  const doc = await tutorialOf(documentId);
  if (!doc) throw new NotFoundError('Document not found');
  if (doc.authorId !== authorId) throw new ForbiddenError('You do not own this document');
  if (doc.typeName !== 'tutorial') throw new ValidationError('Document type must be tutorial');
  if (doc.isAssessment === enabled) return;

  const [[practiced], [graded]] = await Promise.all([
    db
      .select({ total: count() })
      .from(exerciseSubmissions)
      .innerJoin(tutorialExercises, eq(exerciseSubmissions.exerciseId, tutorialExercises.id))
      .where(
        and(
          eq(tutorialExercises.documentId, documentId),
          eq(tutorialExercises.type, 'quiz'),
          ne(exerciseSubmissions.profileId, authorId)
        )
      ),
    db.select({ total: count() }).from(assessmentResults).where(eq(assessmentResults.documentId, documentId)),
  ]);
  if (practiced!.total > 0 || graded!.total > 0) {
    throw new ConflictError('Readers have already answered this tutorial');
  }

  await db.update(documents).set({ isAssessment: enabled }).where(eq(documents.id, documentId));
}

/** The rows of someone's passport, or the one about a document, newest first. */
async function entriesOf(profileId: string, viewerProfileId?: string, documentId?: string): Promise<PassportEntry[]> {
  const isSelf = profileId === viewerProfileId;
  const rows = await db
    .select({
      documentId: assessmentResults.documentId,
      attempts: assessmentResults.attempts,
      isPublic: assessmentResults.isPublic,
      title: documents.title,
      abstract: documents.abstract,
      slug: documents.slug,
      status: documents.status,
      deletedAt: documents.deletedAt,
      publishedAt: documents.publishedAt,
      authorId: profiles.id,
      username: profiles.username,
      displayName: profiles.displayName,
      authorIsPrivate: profiles.isPrivate,
      authorDeletedAt: profiles.deletedAt,
      userDeletedAt: users.deletedAt,
    })
    .from(assessmentResults)
    .innerJoin(documents, eq(assessmentResults.documentId, documents.id))
    .innerJoin(profiles, eq(documents.authorId, profiles.id))
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(
      and(
        eq(assessmentResults.profileId, profileId),
        isSelf ? undefined : eq(assessmentResults.isPublic, true),
        documentId ? eq(assessmentResults.documentId, documentId) : undefined
      )
    )
    .orderBy(desc(assessmentResults.updatedAt), desc(assessmentResults.id));

  const entries: PassportEntry[] = [];
  for (const row of rows) {
    const best = bestOf(row.attempts);
    if (!best) continue;
    const authorGone = row.authorDeletedAt !== null || row.userDeletedAt !== null;
    const published = row.status === 'published' && row.deletedAt === null && !authorGone;
    // On someone else's passport, a private author's tutorial must not come to light.
    if (!isSelf && (!published || row.authorIsPrivate)) continue;
    const readable = published && (await canViewAuthor(row.authorId, row.authorIsPrivate, viewerProfileId));

    const byLevel = EXERCISE_LEVELS.map((level) => ({
      level,
      ...tally(best.answers.filter((a) => a.level === level)),
    })).filter(({ total }) => total > 0);
    entries.push({
      documentId: row.documentId,
      title: readable ? row.title : best.title,
      abstract: readable ? row.abstract : null,
      publishedAt: row.publishedAt,
      author: authorGone ? null : { username: row.username, displayName: row.displayName },
      slug: readable ? row.slug : null,
      percent: best.percent,
      submittedAt: best.submittedAt,
      attempts: row.attempts.length,
      levels: byLevel.map(({ level }) => level),
      questions: tally(best.answers),
      own: isSelf
        ? {
            isPublic: row.isPublic,
            byLevel,
            improve: improvements(best.answers),
            retryAt: retryAt(row.attempts.at(-1)?.submittedAt),
          }
        : null,
    });
  }
  return entries;
}

/**
 * Where a reader stands in a graded tutorial.
 * @param profileId - The reader
 * @param documentId - The tutorial
 * @returns How many questions it has, the reader's result and when they may take it again
 * @throws NotFoundError if it does not exist, is hidden from the reader, or is not graded
 */
export async function getAssessment(profileId: string, documentId: string): Promise<AssessmentStatus> {
  const doc = await tutorialOf(documentId);
  if (!doc?.isAssessment || doc.typeName !== 'tutorial' || !(await readableBy(documentId, profileId))) {
    throw new NotFoundError('Assessment not found');
  }
  const [questions, [result]] = await Promise.all([questionsOf(documentId), entriesOf(profileId, profileId, documentId)]);
  return {
    isAuthor: doc.authorId === profileId,
    questions: questions.length,
    minQuestions: MIN_QUESTIONS,
    retryAt: result?.own?.retryAt ?? null,
    result: result ?? null,
  };
}

/**
 * Hand in every answer of a graded tutorial at once.
 * @param profileId - Who answers
 * @param documentId - The tutorial
 * @param answers - One per question, blank ones as null
 * @returns Where the reader stands now; `result` is by the best attempt, and `attempt` is this one
 * @throws NotFoundError if it is not published, is hidden from the reader, or is not graded
 * @throws ForbiddenError if the reader is its author
 * @throws ValidationError if it has too few questions
 * @throws ConflictError if the questions changed since, or it is too early to try again
 */
export async function submitAttempt(
  profileId: string,
  documentId: string,
  answers: SubmitAttemptInput['answers']
): Promise<AssessmentStatus & { attempt: { percent: number } }> {
  const doc = await tutorialOf(documentId);
  if (
    !doc?.isAssessment ||
    doc.typeName !== 'tutorial' ||
    doc.status !== 'published' ||
    !(await readableBy(documentId, profileId))
  ) {
    throw new NotFoundError('Assessment not found');
  }
  if (doc.authorId === profileId) throw new ForbiddenError('An author cannot take their own assessment');

  const questions = await questionsOf(documentId);
  if (questions.length < MIN_QUESTIONS) {
    throw new ValidationError(`An assessment needs at least ${MIN_QUESTIONS} questions`);
  }
  const changed = () => new ConflictError('The questions have changed. Load them again');
  if (new Set(answers.map((a) => a.exerciseId)).size !== answers.length || answers.length !== questions.length) {
    throw changed();
  }

  // In the order handed in, which is the one the reader saw: the text decides it, and the API does not read the text.
  const byId = new Map(questions.map((q) => [q.id, q]));
  const graded = answers.map(({ exerciseId, answer }): GradedAnswer => {
    const exercise = byId.get(exerciseId);
    if (!exercise) throw changed();
    const data = exercise.data as {
      question: string;
      options: string[];
      correctIndex: number;
      explanations?: string[];
      topic?: string | null;
    };
    const picked = answer === null ? -1 : data.options.indexOf(answer);
    if (answer !== null && picked < 0) throw changed();
    return {
      question: data.question,
      topic: data.topic?.trim() || null,
      level: exercise.level,
      answer,
      isCorrect: answer !== null && answer === data.options[data.correctIndex],
      explanation: data.explanations?.[picked] ?? null,
    };
  });
  const percent = percentOf(graded);

  await db.transaction(async (tx) => {
    const mine = and(eq(assessmentResults.profileId, profileId), eq(assessmentResults.documentId, documentId));
    await tx.insert(assessmentResults).values({ id: createId(), profileId, documentId }).onConflictDoNothing();
    // Locked, so two hand-ins at once cannot both count.
    const [row] = await tx.select().from(assessmentResults).where(mine).for('update');
    const now = new Date();
    if (retryAt(row!.attempts.at(-1)?.submittedAt, now)) {
      throw new ConflictError('It is too early to take this assessment again');
    }
    await tx
      .update(assessmentResults)
      .set({
        attempts: [...row!.attempts, { submittedAt: now.toISOString(), title: doc.title, percent, answers: graded }],
        updatedAt: now,
      })
      .where(mine);
  });

  return { ...(await getAssessment(profileId, documentId)), attempt: { percent } };
}

/**
 * Someone's graded tutorials. They get all of them with the details; anyone else, only the ones made public.
 * @param username - Whose passport
 * @param viewerProfileId - Who is looking, when signed in
 * @returns The entries, newest first; none when the profile is private to the viewer
 * @throws NotFoundError if the profile does not exist
 */
export async function getPassport(username: string, viewerProfileId?: string): Promise<PassportEntry[]> {
  const [profile] = await db
    .select({ id: profiles.id, isPrivate: profiles.isPrivate })
    .from(profiles)
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(and(matchUsername(profiles.username, username), isNull(profiles.deletedAt), isNull(users.deletedAt)))
    .limit(1);
  if (!profile) throw new NotFoundError('Profile not found');
  if (!(await canViewAuthor(profile.id, profile.isPrivate, viewerProfileId))) return [];
  return entriesOf(profile.id, viewerProfileId);
}

/**
 * Show a result on the public profile, or take it back.
 * @param profileId - The person graded
 * @param documentId - The tutorial
 * @param isPublic - Whether visitors see it
 * @throws NotFoundError if they have no result in it
 */
export async function setResultPublic(profileId: string, documentId: string, isPublic: boolean): Promise<void> {
  // `updatedAt` stays: it orders the passport by the last hand-in.
  const changed = await db
    .update(assessmentResults)
    .set({ isPublic })
    .where(and(eq(assessmentResults.profileId, profileId), eq(assessmentResults.documentId, documentId)))
    .returning({ id: assessmentResults.id });
  if (changed.length === 0) throw new NotFoundError('Result not found');
}
