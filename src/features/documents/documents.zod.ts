import { z } from 'zod';
import { httpUrlSchema } from '../../utils/url';

/** A project's fact sheet, beside its title. Every field is optional; an empty one is left out. */
export const projectSheetSchema = z.object({
  role: z.string().trim().max(80).optional(),
  year: z.string().trim().max(20).optional(),
  client: z.string().trim().max(80).optional(),
  tools: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  status: z.enum(['inProgress', 'done', 'paused']).optional(),
  links: z.array(z.object({ label: z.string().trim().min(1).max(60), url: httpUrlSchema() })).max(6).optional(),
}).strict();

export type ProjectSheet = z.infer<typeof projectSheetSchema>;

const styleFields = {
  typography: z.enum(['sans', 'serif', 'mono', 'geometric']).optional(),
  paperStyle: z.record(z.string(), z.unknown()).nullable().optional(),
  paperTexture: z.record(z.string(), z.unknown()).nullable().optional(),
  coverSettings: z.record(z.string(), z.unknown()).nullable().optional(),
  cardSettings: z.record(z.string(), z.unknown()).nullable().optional(),
  documentHeader: z.record(z.string(), z.unknown()).nullable().optional(),
  documentFooter: z.record(z.string(), z.unknown()).nullable().optional(),
  documentSignature: z.record(z.string(), z.unknown()).nullable().optional(),
};

export const createDocumentSchema = z.object({
  title: z.string().min(1, 'Title is required').max(200),
  abstract: z.string().max(500).nullable().optional(),
  content: z.record(z.string(), z.unknown()).nullable().optional(),
  coverImageUrl: httpUrlSchema().nullable().optional(),
  projectSheet: projectSheetSchema.nullable().optional(),
  type: z.string().min(1, 'Document type is required'),
  slug: z.string().regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens').max(100).optional(),
  categoryId: z.string().cuid2().nullable().optional(),
  tags: z.array(z.string().max(30)).max(5).optional(),
  organizationId: z.string().min(1).max(64).nullable().optional(),
  ...styleFields,
});
export const updateDocumentSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  abstract: z.string().max(500).nullable().optional(),
  content: z.record(z.string(), z.unknown()).nullable().optional(),
  coverImageUrl: httpUrlSchema().nullable().optional(),
  projectSheet: projectSheetSchema.nullable().optional(),
  type: z.string().min(1).optional(),
  slug: z.string().regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens').max(100).optional(),
  ...styleFields,
  categoryId: z.string().cuid2().nullable().optional(),
  tags: z.array(z.string().max(30)).max(5).optional(),
  organizationId: z.string().min(1).max(64).nullable().optional(),
  /** The `updatedAt` this edit started from: when the document changed since, the save is refused with 409. */
  baseUpdatedAt: z.string().datetime().optional(),
});

export type CreateDocumentInput = z.infer<typeof createDocumentSchema>;
export type UpdateDocumentInput = z.infer<typeof updateDocumentSchema>;

export const feedQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20).optional(),
  type: z.string().optional(),
  author: z.string().optional(),
  q: z.string().min(1).max(100).optional(),
  sort: z.enum(['recent', 'popular']).default('recent').optional(),
  category: z.string().optional(),
  tag: z.string().optional(),
  organization: z.string().min(1).max(64).optional(),
});

export const authorFeedQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20).optional(),
  type: z.string().optional(),
});

export const organizationFeedQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20).optional(),
  type: z.string().optional(),
  sort: z.enum(['recent', 'popular']).default('recent').optional(),
});

export type FeedQueryInput = z.infer<typeof feedQuerySchema>;
export type AuthorFeedQueryInput = z.infer<typeof authorFeedQuerySchema>;
