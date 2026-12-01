import { z } from 'zod';
import { sectionColorSchema } from '../books/books.zod';

/** W3C text-quote selector; prefix/suffix are short context (the front keeps 32 chars). */
export const anchorSchema = z.object({
  exact: z.string().min(1).max(2000),
  prefix: z.string().max(200),
  suffix: z.string().max(200),
});

const boardPoint = z.number().finite().min(-100_000).max(100_000);
const boardSize = z.number().finite().min(1).max(10_000);

export const createAnnotationSchema = z
  .object({
    bookId: z.string().nullable().optional(),
    documentId: z.string().nullable().optional(),
    sectionId: z.string().nullable().optional(),
    anchor: anchorSchema.nullable().optional(),
    text: z.string().max(5000).optional(),
    color: sectionColorSchema.nullable().optional(),
    board: z.object({ x: boardPoint, y: boardPoint }).nullable().optional(),
    size: z.object({ w: boardSize, h: boardSize }).nullable().optional(),
  })
  .refine((v) => v.bookId || v.documentId, { message: 'bookId or documentId is required', path: ['bookId'] })
  .refine((v) => !v.anchor || v.documentId, { message: 'A marked passage needs its documentId', path: ['anchor'] })
  .refine((v) => !v.sectionId || v.bookId, { message: 'A section needs its bookId', path: ['sectionId'] });

export const updateAnnotationSchema = z.object({
  sectionId: z.string().nullable().optional(),
  anchor: anchorSchema.nullable().optional(),
  text: z.string().max(5000).optional(),
  color: sectionColorSchema.nullable().optional(),
  board: z.object({ x: boardPoint, y: boardPoint }).nullable().optional(),
  size: z.object({ w: boardSize, h: boardSize }).nullable().optional(),
});

export const annotationQuerySchema = z
  .object({
    bookId: z.string().optional(),
    documentId: z.string().optional(),
  })
  .refine((v) => v.bookId || v.documentId, { message: 'bookId or documentId is required', path: ['bookId'] });

export type CreateAnnotationInput = z.infer<typeof createAnnotationSchema>;
export type UpdateAnnotationInput = z.infer<typeof updateAnnotationSchema>;
export type AnnotationQuery = z.infer<typeof annotationQuerySchema>;
