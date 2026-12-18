import { z } from 'zod';

/** Dossier cover code, e.g. TRL-004. */
const codeSchema = z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9-]+$/, 'Code must be letters, digits and hyphens');

/**
 * Tab color. Rendered as a CSS value, so only plain colors pass: hex or
 * oklch() with bare numbers (no url(), var() or other functions).
 */
export const colorSchema = z
  .string()
  .regex(
    /^(#[0-9A-Fa-f]{6}|oklch\(\s*\d+(\.\d+)?%?\s+\d+(\.\d+)?\s+\d+(\.\d+)?\s*\))$/,
    'Color must be #rrggbb or oklch(L C H)'
  );

/** The author's sticker on a sheet: a closed list, so the reader sees it translated. */
export const trailStampSchema = z.enum(['required', 'deliver', 'reviewed', 'optional']);

export const createTrailSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  description: z.string().max(500).nullable().optional(),
  code: codeSchema.nullable().optional(),
  categoryId: z.string().nullable().optional(),
});

export const updateTrailSchema = createTrailSchema.partial();

export const addItemSchema = z.object({
  documentId: z.string(),
  sectionId: z.string().nullable().optional(),
  position: z.number().int().min(1).optional(),
  introText: z.string().max(1000).nullable().optional(),
  stamp: trailStampSchema.nullable().optional(),
});

export const updateItemSchema = z.object({
  sectionId: z.string().nullable().optional(),
  position: z.number().int().min(1).optional(),
  introText: z.string().max(1000).nullable().optional(),
  stamp: trailStampSchema.nullable().optional(),
});

export const reorderItemsSchema = z.object({
  /** Every item of the trail, once, in reading order. */
  items: z.array(z.string()).min(1),
});

export const createSectionSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(80),
  color: colorSchema.nullable().optional(),
  position: z.number().int().min(1).optional(),
});

export const updateSectionSchema = createSectionSchema.partial();

export type CreateTrailInput = z.infer<typeof createTrailSchema>;
export type UpdateTrailInput = z.infer<typeof updateTrailSchema>;
export type AddItemInput = z.infer<typeof addItemSchema>;
export type UpdateItemInput = z.infer<typeof updateItemSchema>;
export type CreateSectionInput = z.infer<typeof createSectionSchema>;
export type UpdateSectionInput = z.infer<typeof updateSectionSchema>;
