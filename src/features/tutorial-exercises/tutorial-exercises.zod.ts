import { z } from 'zod';
import { httpUrlSchema } from '../../utils/url';
import { EXERCISE_LEVELS } from './tutorial-exercises.schema';

const codeExerciseDataSchema = z.object({
  prompt: z.string().min(1),
  language: z.enum(['javascript', 'typescript']),
  initialCode: z.string(),
  expectedOutput: z.string().min(1),
});

const TEXT_MAX = 5000;

// null comes first: tried as a string, Fastify's body coercion turns it into ''.
const nullableText = (max: number) => z.union([z.null(), z.string().max(max)]);

const codeSnippetSchema = z
  .object({
    language: nullableText(40),
    text: z.string().max(20_000),
  })
  .nullable()
  .optional();

const imageUrlSchema = httpUrlSchema().nullable().optional();

const quizExerciseDataSchema = z.object({
  question: z.string().min(1).max(TEXT_MAX),
  options: z.array(z.string().min(1).max(500)).min(2).max(6),
  correctIndex: z.number().int().min(0),
  /** Why each option is right or wrong, in the order of `options`. */
  explanations: z.array(z.string().min(1).max(1000)).min(2).max(6),
  /** What the question is about; a graded tutorial names it among what to improve. */
  topic: nullableText(60).optional(),
  code: codeSnippetSchema,
});

const practiceExerciseDataSchema = z.object({
  prompt: z.string().min(1).max(TEXT_MAX),
  code: codeSnippetSchema,
  result: nullableText(TEXT_MAX).optional(),
  resultImageUrl: imageUrlSchema,
});

const level = z.enum(EXERCISE_LEVELS).optional();

export const createExerciseSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('code'),
    level,
    data: codeExerciseDataSchema,
  }),
  z.object({
    type: z.literal('quiz'),
    level,
    data: quizExerciseDataSchema
      .refine((quiz) => quiz.correctIndex < quiz.options.length, {
        message: 'The right answer must be one of the options',
        path: ['correctIndex'],
      })
      .refine((quiz) => quiz.explanations.length === quiz.options.length, {
        message: 'Every option needs its explanation',
        path: ['explanations'],
      }),
  }),
  z.object({
    type: z.literal('practice'),
    level,
    data: practiceExerciseDataSchema,
  }),
]);

/** The service checks the merged exercise against `createExerciseSchema`. */
export const updateExerciseSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('code'),
    level,
    data: codeExerciseDataSchema.partial(),
  }),
  z.object({
    type: z.literal('quiz'),
    level,
    data: quizExerciseDataSchema.partial(),
  }),
  z.object({
    type: z.literal('practice'),
    level,
    data: practiceExerciseDataSchema.partial(),
  }),
]);

export const reorderExercisesSchema = z.object({
  ids: z.array(z.string()).min(1).max(500),
});

export const submitCodeAnswerSchema = z.object({
  type: z.literal('code'),
  code: z.string().min(1),
});

export const submitQuizAnswerSchema = z.object({
  type: z.literal('quiz'),
  answerIndex: z.number().int().min(0),
});

export const submitPracticeSchema = z.object({
  type: z.literal('practice'),
});

export const submitAnswerSchema = z.discriminatedUnion('type', [
  submitCodeAnswerSchema,
  submitQuizAnswerSchema,
  submitPracticeSchema,
]);

export type CreateExerciseInput = z.infer<typeof createExerciseSchema>;
export type UpdateExerciseInput = z.infer<typeof updateExerciseSchema>;
export type SubmitAnswerInput = z.infer<typeof submitAnswerSchema>;
