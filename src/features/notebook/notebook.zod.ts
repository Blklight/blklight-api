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

export type CreatePageInput = z.infer<typeof createPageSchema>;
export type MovePageInput = z.infer<typeof movePageSchema>;
