import { eq, and, or, isNull, asc, inArray, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import { tutorialExercises, exerciseSubmissions, TutorialExercise } from './tutorial-exercises.schema';
import { documents, documentTypes } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { requireFeature } from '../../config/features';
import { executeCode, type SupportedLanguage } from '../../utils/sandbox';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { createExerciseSchema } from './tutorial-exercises.zod';
import type { CreateExerciseInput, UpdateExerciseInput, SubmitAnswerInput } from './tutorial-exercises.zod';

export interface SubmissionResult {
  isCorrect: boolean;
  attemptsCount: number;
  /** Quizzes: why the chosen option is right or wrong; null on quizzes from before explanations. */
  explanation?: string | null;
}

async function getDocumentAuthorId(documentId: string): Promise<string | null> {
  const result = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, documentId), isNull(documents.deletedAt)))
    .limit(1);
  return result.length > 0 ? result[0]!.authorId : null;
}

/**
 * Validate that a document exists, is not deleted, and is of type 'tutorial'.
 * @param documentId - The document ID to validate
 * @throws NotFoundError if document not found or deleted
 * @throws ValidationError if document type is not 'tutorial'
 */
export async function validateTutorialType(documentId: string): Promise<void> {
  const result = await db
    .select({
      id: documents.id,
      typeName: documentTypes.name,
    })
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .where(and(eq(documents.id, documentId), isNull(documents.deletedAt)))
    .limit(1);

  if (result.length === 0) {
    throw new NotFoundError('Document not found');
  }

  const doc = result[0]!;
  if (doc.typeName !== 'tutorial') {
    throw new ValidationError('Document type must be tutorial');
  }
}

/**
 * Create a new exercise for a tutorial document.
 * @param authorId - The author's profile ID
 * @param documentId - The document ID
 * @param data - The exercise data (code or quiz type)
 * @returns The created exercise
 * @throws NotFoundError if document not found
 * @throws ValidationError if document is not a tutorial
 * @throws ForbiddenError if author does not own the document
 */
export async function createExercise(
  authorId: string,
  documentId: string,
  data: CreateExerciseInput
): Promise<TutorialExercise> {
  await validateTutorialType(documentId);

  const docAuthorId = await getDocumentAuthorId(documentId);
  if (docAuthorId !== authorId) {
    throw new ForbiddenError('You do not own this document');
  }

  const now = new Date();
  const newExercise = {
    id: createId(),
    documentId,
    type: data.type,
    data: data.data as unknown as Record<string, unknown>,
    level: data.level,
    position: sql<number>`(select coalesce(max(${tutorialExercises.position}), 0) + 1 from ${tutorialExercises} where ${tutorialExercises.documentId} = ${documentId})`,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(tutorialExercises).values(newExercise);

  const created = await db
    .select()
    .from(tutorialExercises)
    .where(eq(tutorialExercises.id, newExercise.id))
    .limit(1);

  return created[0]!;
}

/**
 * Update an existing exercise.
 * @param authorId - The author's profile ID
 * @param id - The exercise ID
 * @param data - The partial exercise data to update
 * @returns The updated exercise
 * @throws NotFoundError if exercise not found
 * @throws ForbiddenError if author does not own the document
 * @throws ValidationError if the type differs from the exercise's
 * @throws ZodError if the merged exercise is not valid
 */
export async function updateExercise(
  authorId: string,
  id: string,
  data: UpdateExerciseInput
): Promise<TutorialExercise> {
  const exerciseResult = await db
    .select()
    .from(tutorialExercises)
    .where(eq(tutorialExercises.id, id))
    .limit(1);

  if (exerciseResult.length === 0) {
    throw new NotFoundError('Exercise not found');
  }

  const exercise = exerciseResult[0]!;
  const docAuthorId = await getDocumentAuthorId(exercise.documentId);
  if (docAuthorId !== authorId) {
    throw new ForbiddenError('You do not own this document');
  }

  if (data.type !== exercise.type) {
    throw new ValidationError("An exercise's type cannot change");
  }

  const { data: newData } = createExerciseSchema.parse({
    type: exercise.type,
    data: { ...(exercise.data as Record<string, unknown>), ...data.data },
  });

  const now = new Date();
  await db
    .update(tutorialExercises)
    .set({ data: newData, level: data.level, updatedAt: now })
    .where(eq(tutorialExercises.id, id));

  const updated = await db
    .select()
    .from(tutorialExercises)
    .where(eq(tutorialExercises.id, id))
    .limit(1);

  return updated[0]!;
}

/**
 * Delete an exercise.
 * @param authorId - The author's profile ID
 * @param id - The exercise ID
 * @throws NotFoundError if exercise not found
 * @throws ForbiddenError if author does not own the document
 */
export async function deleteExercise(authorId: string, id: string): Promise<void> {
  const exerciseResult = await db
    .select()
    .from(tutorialExercises)
    .where(eq(tutorialExercises.id, id))
    .limit(1);

  if (exerciseResult.length === 0) {
    throw new NotFoundError('Exercise not found');
  }

  const exercise = exerciseResult[0]!;
  const docAuthorId = await getDocumentAuthorId(exercise.documentId);
  if (docAuthorId !== authorId) {
    throw new ForbiddenError('You do not own this document');
  }

  await db.delete(tutorialExercises).where(eq(tutorialExercises.id, id));
}

/**
 * Put a document's exercises in a new order.
 * @param authorId - The author's profile ID
 * @param documentId - The document ID
 * @param ids - Every exercise of the document, once, in the new order
 * @throws NotFoundError if document not found
 * @throws ForbiddenError if author does not own the document
 * @throws ValidationError if the ids are not exactly the document's exercises
 */
export async function reorderExercises(authorId: string, documentId: string, ids: string[]): Promise<void> {
  const docAuthorId = await getDocumentAuthorId(documentId);
  if (!docAuthorId) throw new NotFoundError('Document not found');
  if (docAuthorId !== authorId) throw new ForbiddenError('You do not own this document');

  const existing = await db
    .select({ id: tutorialExercises.id })
    .from(tutorialExercises)
    .where(eq(tutorialExercises.documentId, documentId));
  const known = new Set(existing.map((row) => row.id));
  if (ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
    throw new ValidationError('The order must list every exercise of the document once');
  }

  await db.transaction(async (tx) => {
    for (const [index, id] of ids.entries()) {
      await tx.update(tutorialExercises).set({ position: index + 1 }).where(eq(tutorialExercises.id, id));
    }
  });
}

/** The document's author when the profile may read it; drafts and private authors stay hidden. */
export async function readableBy(documentId: string, profileId: string): Promise<string | null> {
  const [doc] = await db
    .select({ status: documents.status, authorId: documents.authorId, authorIsPrivate: profiles.isPrivate })
    .from(documents)
    .innerJoin(profiles, eq(documents.authorId, profiles.id))
    .where(and(eq(documents.id, documentId), isNull(documents.deletedAt)))
    .limit(1);
  if (!doc) return null;
  if (doc.authorId === profileId) return doc.authorId;
  if (doc.status !== 'published') return null;
  return (await canViewAuthor(doc.authorId, doc.authorIsPrivate, profileId)) ? doc.authorId : null;
}

/**
 * How hard each document's exercises are, for its card. Only what the site shows counts, so `code` exercises are out.
 * @param documentIds - The documents on the page
 * @returns The distinct levels by document id; documents without exercises are absent
 */
export async function getExerciseLevels(documentIds: string[]): Promise<Map<string, string[]>> {
  const levels = new Map<string, string[]>();
  if (documentIds.length === 0) return levels;
  const rows = await db
    .selectDistinct({ documentId: tutorialExercises.documentId, level: tutorialExercises.level })
    .from(tutorialExercises)
    .innerJoin(documents, eq(tutorialExercises.documentId, documents.id))
    .where(
      and(
        inArray(tutorialExercises.documentId, documentIds),
        // A graded tutorial shows no practice.
        or(
          eq(tutorialExercises.type, 'quiz'),
          and(eq(tutorialExercises.type, 'practice'), eq(documents.isAssessment, false))
        )
      )
    );
  for (const { documentId, level } of rows) {
    levels.set(documentId, [...(levels.get(documentId) ?? []), level]);
  }
  return levels;
}

async function isAssessment(documentId: string): Promise<boolean> {
  const [doc] = await db
    .select({ isAssessment: documents.isAssessment })
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1);
  return doc?.isAssessment ?? false;
}

async function orderedExercises(documentId: string): Promise<TutorialExercise[]> {
  return db
    .select()
    .from(tutorialExercises)
    .where(eq(tutorialExercises.documentId, documentId))
    .orderBy(asc(tutorialExercises.position), asc(tutorialExercises.createdAt));
}

function withoutAnswer(exercise: TutorialExercise): TutorialExercise {
  const { expectedOutput, correctIndex, explanations, ...data } = exercise.data as Record<string, unknown>;
  return { ...exercise, data };
}

/**
 * A document's exercises as any reader gets them, answers stripped. The caller has already decided that the
 * document can be read.
 * @param documentId - The document ID
 * @returns Exercises in the author's order
 */
export async function getPublicExercises(documentId: string): Promise<TutorialExercise[]> {
  return (await orderedExercises(documentId)).map(withoutAnswer);
}

/**
 * A document's exercises for a signed-in profile, each with whether that profile solved it. The author gets every
 * answer, and a reader those of what they solved. In a graded tutorial a reader never gets any.
 * @param documentId - The document ID
 * @param viewerProfileId - Profile reading the exercises; only the author can read a draft's
 * @returns Exercises in the author's order
 * @throws NotFoundError if document not found or hidden from the viewer
 */
export async function getExercises(
  documentId: string,
  viewerProfileId: string
): Promise<(TutorialExercise & { solved: boolean })[]> {
  const authorId = await readableBy(documentId, viewerProfileId);
  if (!authorId) throw new NotFoundError('Document not found');

  const exercises = await orderedExercises(documentId);
  if (exercises.length === 0) return [];
  if (authorId !== viewerProfileId && (await isAssessment(documentId))) {
    return exercises.map((ex) => ({ ...withoutAnswer(ex), solved: false }));
  }
  const submissions = await db
    .select({ exerciseId: exerciseSubmissions.exerciseId, attempts: exerciseSubmissions.attempts })
    .from(exerciseSubmissions)
    .where(
      and(
        eq(exerciseSubmissions.profileId, viewerProfileId),
        inArray(exerciseSubmissions.exerciseId, exercises.map((ex) => ex.id))
      )
    );
  const solved = new Set(
    submissions
      .filter((row) => (row.attempts as { isCorrect: boolean }[]).some((attempt) => attempt.isCorrect))
      .map((row) => row.exerciseId)
  );

  return exercises.map((ex) => ({
    ...(authorId === viewerProfileId || solved.has(ex.id) ? ex : withoutAnswer(ex)),
    solved: solved.has(ex.id),
  }));
}

/**
 * Submit an answer to an exercise.
 * @param profileId - The profile ID of the submitting user
 * @param exerciseId - The exercise ID
 * @param submission - The answer submission
 * @returns Result indicating if the answer is correct and attempt count
 * @throws NotFoundError if the exercise does not exist or its document is hidden from the profile
 * @throws ValidationError if the answer is for another type of exercise, or the tutorial is graded
 */
export async function submitAnswer(
  profileId: string,
  exerciseId: string,
  submission: SubmitAnswerInput
): Promise<SubmissionResult> {
  const [exercise] = await db
    .select()
    .from(tutorialExercises)
    .where(eq(tutorialExercises.id, exerciseId))
    .limit(1);

  if (!exercise || !(await readableBy(exercise.documentId, profileId))) {
    throw new NotFoundError('Exercise not found');
  }
  if (submission.type !== exercise.type) {
    throw new ValidationError("The answer's type must match the exercise's");
  }
  if (await isAssessment(exercise.documentId)) {
    throw new ValidationError('A graded tutorial is answered all at once');
  }

  const data = exercise.data as Record<string, unknown>;

  let isCorrect = false;
  let feedback: Pick<SubmissionResult, 'explanation'> = {};

  if (submission.type === 'quiz') {
    const correctIndex = data.correctIndex as number;
    if (submission.answerIndex >= (data.options as string[]).length) {
      throw new ValidationError('The answer must be one of the options');
    }
    isCorrect = submission.answerIndex === correctIndex;
    feedback = { explanation: (data.explanations as string[] | undefined)?.[submission.answerIndex] ?? null };
  } else if (submission.type === 'practice') {
    // The reader compares with the expected result and says it is done.
    isCorrect = true;
  } else {
    requireFeature('codeSandbox');
    const expectedOutput = data.expectedOutput as string;
    const language = data.language as SupportedLanguage;
    const output = await executeCode(submission.code, language);
    isCorrect = output.trim() === expectedOutput.trim();
  }

  const attempt = {
    isCorrect,
    submittedAt: new Date().toISOString(),
    codeSubmitted: submission.type === 'code' ? submission.code : null,
  };

  const existingSubmission = await db
    .select()
    .from(exerciseSubmissions)
    .where(
      and(
        eq(exerciseSubmissions.profileId, profileId),
        eq(exerciseSubmissions.exerciseId, exerciseId)
      )
    )
    .limit(1);

  if (existingSubmission.length > 0) {
    const current = existingSubmission[0]!;
    const currentAttempts = (current.attempts as unknown[]) ?? [];
    const updatedAttempts = [...currentAttempts, attempt];

    await db
      .update(exerciseSubmissions)
      .set({ attempts: updatedAttempts as unknown, updatedAt: new Date() })
      .where(eq(exerciseSubmissions.id, current.id));

    return { isCorrect, attemptsCount: updatedAttempts.length, ...feedback };
  }

  const newSubmission = {
    id: createId(),
    profileId,
    exerciseId,
    attempts: [attempt],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  await db.insert(exerciseSubmissions).values(newSubmission);

  return { isCorrect, attemptsCount: 1, ...feedback };
}

/**
 * Take back a practice marked as done. Nothing to take back is not an error.
 * @param profileId - The profile that marked it
 * @param exerciseId - The exercise ID
 * @throws NotFoundError if the exercise does not exist or its document is hidden from the profile
 * @throws ValidationError if the exercise is not a practice: an answer once found stays found
 */
export async function clearSubmission(profileId: string, exerciseId: string): Promise<void> {
  const [exercise] = await db
    .select({ type: tutorialExercises.type, documentId: tutorialExercises.documentId })
    .from(tutorialExercises)
    .where(eq(tutorialExercises.id, exerciseId))
    .limit(1);

  if (!exercise || !(await readableBy(exercise.documentId, profileId))) {
    throw new NotFoundError('Exercise not found');
  }
  if (exercise.type !== 'practice') {
    throw new ValidationError('Only a practice can be unmarked');
  }

  await db
    .delete(exerciseSubmissions)
    .where(and(eq(exerciseSubmissions.profileId, profileId), eq(exerciseSubmissions.exerciseId, exerciseId)));
}
