import { z } from 'zod';

export const createPageSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  parentId: z.string().min(1).nullable().optional(),
});

export const movePageSchema = z.object({
  parentId: z.string().min(1).nullable(),
  /** Index among the new siblings; past the end means last. */
  position: z.number().int().min(0),
});

export const addSourceSchema = z.object({
  /** The published document the passage comes from, as in its public URL. */
  username: z.string().min(1).max(100),
  slug: z.string().min(1).max(300),
  quote: z.object({
    exact: z.string().trim().min(1, 'Quote is required').max(2000),
    prefix: z.string().max(64).default(''),
    suffix: z.string().max(64).default(''),
  }),
  /** The reader's comment on the passage, filed as a note under it. */
  comment: z.string().trim().max(5000).optional(),
});

export const searchSchema = z.object({ q: z.string().trim().min(2).max(100) });

export type CreatePageInput = z.infer<typeof createPageSchema>;
export type MovePageInput = z.infer<typeof movePageSchema>;
export type AddSourceInput = z.infer<typeof addSourceSchema>;
