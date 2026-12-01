import { z } from 'zod';
import { httpUrlSchema } from '../../utils/url';

export const headingSchema = z.object({
  level: z.number().int().min(1).max(6),
  text: z.string(),
  anchor: z.string(),
});

export const tocItemSchema = z.object({
  chapterId: z.string(),
  title: z.string(),
  headings: z.array(headingSchema),
});

/** Dossier cover code, e.g. TRL-004. */
const bookCodeSchema = z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9-]+$/, 'Code must be letters, digits and hyphens');

/**
 * Tab color. Rendered as a CSS value, so only plain colors pass: hex or
 * oklch() with bare numbers (no url(), var() or other functions).
 */
export const sectionColorSchema = z
  .string()
  .regex(
    /^(#[0-9A-Fa-f]{6}|oklch\(\s*\d+(\.\d+)?%?\s+\d+(\.\d+)?\s+\d+(\.\d+)?\s*\))$/,
    'Color must be #rrggbb or oklch(L C H)'
  );

export const createBookSchema = z.object({
  title: z.string().min(1, 'Title is required').max(200),
  description: z.string().max(500).nullable().optional(),
  coverImageUrl: httpUrlSchema().nullable().optional(),
  slug: z.string().regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens').max(100).optional(),
  categoryId: z.string().cuid2().nullable().optional(),
  tags: z.array(z.string().max(30)).max(5).optional(),
  code: bookCodeSchema.nullable().optional(),
});

export const updateBookSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(500).nullable().optional(),
  coverImageUrl: httpUrlSchema().nullable().optional(),
  slug: z.string().regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens').max(100).optional(),
  categoryId: z.string().cuid2().nullable().optional(),
  tags: z.array(z.string().max(30)).max(5).optional(),
  code: bookCodeSchema.nullable().optional(),
});

export const addChapterSchema = z.object({
  documentId: z.string().cuid2(),
  position: z.number().int().min(1).optional(),
  introText: z.string().max(1000).nullable().optional(),
  outroText: z.string().max(1000).nullable().optional(),
  sectionId: z.string().nullable().optional(),
});

export const updateChapterSchema = z.object({
  introText: z.string().max(1000).nullable().optional(),
  outroText: z.string().max(1000).nullable().optional(),
  position: z.number().int().min(1).optional(),
  sectionId: z.string().nullable().optional(),
});

export const createSectionSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(80),
  color: sectionColorSchema.nullable().optional(),
  position: z.number().int().min(1).optional(),
});

export const updateSectionSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  color: sectionColorSchema.nullable().optional(),
  position: z.number().int().min(1).optional(),
});

export const reorderChaptersSchema = z.object({
  chapters: z.array(z.object({
    id: z.string(),
    position: z.number().int().min(1),
  })),
});

export const updateTocSchema = z.object({
  toc: z.array(tocItemSchema),
});

export const bookFeedQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20).optional(),
  category: z.string().optional(),
  tag: z.string().optional(),
  q: z.string().min(1).max(100).optional(),
  sort: z.enum(['recent', 'popular']).default('recent').optional(),
});

export type CreateBookInput = z.infer<typeof createBookSchema>;
export type UpdateBookInput = z.infer<typeof updateBookSchema>;
export type AddChapterInput = z.infer<typeof addChapterSchema>;
export type UpdateChapterInput = z.infer<typeof updateChapterSchema>;
export type ReorderChaptersInput = z.infer<typeof reorderChaptersSchema>;
export type UpdateTocInput = z.infer<typeof updateTocSchema>;
export type BookFeedQueryInput = z.infer<typeof bookFeedQuerySchema>;
export type CreateSectionInput = z.infer<typeof createSectionSchema>;
export type UpdateSectionInput = z.infer<typeof updateSectionSchema>;
