import { z } from 'zod';

export const setAssessmentSchema = z.object({ enabled: z.boolean() }).strict();

export const submitAttemptSchema = z.object({
  answers: z
    .array(
      z.object({
        exerciseId: z.string().min(1).max(64),
        // The option's text, not its place: the author may have moved the options since the page was opened.
        // null comes first: tried as a string, Fastify's body coercion turns it into ''.
        answer: z.union([z.null(), z.string().max(500)]),
      }).strict()
    )
    .min(1)
    .max(500),
}).strict();

export const setPublicSchema = z.object({ isPublic: z.boolean() }).strict();

export type SubmitAttemptInput = z.infer<typeof submitAttemptSchema>;
