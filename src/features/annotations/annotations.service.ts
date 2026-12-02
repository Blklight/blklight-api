import { eq, and, isNull, or, asc } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import { annotations, Annotation } from './annotations.schema';
import { books, bookChapters, bookSections } from '../books/books.schema';
import { documents } from '../documents/documents.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { profiles } from '../profiles/profiles.schema';
import { NotFoundError, ValidationError } from '../../utils/errors';
import type { AnnotationQuery, CreateAnnotationInput, UpdateAnnotationInput } from './annotations.zod';

export interface AnnotationDto {
  id: string;
  bookId: string | null;
  documentId: string | null;
  sectionId: string | null;
  anchor: { exact: string; prefix: string; suffix: string } | null;
  text: string;
  color: string | null;
  board: { x: number; y: number } | null;
  size: { w: number; h: number } | null;
  visibility: string;
  createdAt: Date;
  updatedAt: Date;
}

function toDto(a: Annotation): AnnotationDto {
  return {
    id: a.id,
    bookId: a.bookId,
    documentId: a.documentId,
    sectionId: a.sectionId,
    anchor: (a.anchor as AnnotationDto['anchor']) ?? null,
    text: a.text,
    color: a.color,
    board: a.boardX !== null && a.boardY !== null ? { x: a.boardX, y: a.boardY } : null,
    size: a.boardW !== null && a.boardH !== null ? { w: a.boardW, h: a.boardH } : null,
    visibility: a.visibility,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

/**
 * A book the reader can see: published (and its author visible to them, as for
 * documents), or their own. Same NotFound for missing and hidden.
 */
async function assertReadableBook(profileId: string, bookId: string): Promise<void> {
  const [book] = await db
    .select({ authorId: books.authorId, isPrivate: profiles.isPrivate })
    .from(books)
    .innerJoin(profiles, eq(books.authorId, profiles.id))
    .where(
      and(
        eq(books.id, bookId),
        isNull(books.deletedAt),
        or(eq(books.status, 'published'), eq(books.authorId, profileId))
      )
    )
    .limit(1);
  if (!book || !(await canViewAuthor(book.authorId, book.isPrivate, profileId))) {
    throw new NotFoundError('Book not found');
  }
}

async function assertReadableDocument(profileId: string, documentId: string): Promise<void> {
  const [doc] = await db
    .select({ authorId: documents.authorId, isPrivate: profiles.isPrivate })
    .from(documents)
    .innerJoin(profiles, eq(documents.authorId, profiles.id))
    .where(
      and(
        eq(documents.id, documentId),
        isNull(documents.deletedAt),
        or(eq(documents.status, 'published'), eq(documents.authorId, profileId))
      )
    )
    .limit(1);
  if (!doc || !(await canViewAuthor(doc.authorId, doc.isPrivate, profileId))) {
    throw new NotFoundError('Document not found');
  }
}

async function assertChapterOf(bookId: string, documentId: string): Promise<void> {
  const [chapter] = await db
    .select({ id: bookChapters.id })
    .from(bookChapters)
    .where(and(eq(bookChapters.bookId, bookId), eq(bookChapters.documentId, documentId)))
    .limit(1);
  if (!chapter) throw new ValidationError('Document is not a chapter of this book');
}

async function assertSectionOf(bookId: string, sectionId: string): Promise<void> {
  const [section] = await db
    .select({ id: bookSections.id })
    .from(bookSections)
    .where(and(eq(bookSections.id, sectionId), eq(bookSections.bookId, bookId)))
    .limit(1);
  if (!section) throw new ValidationError('Section not found in this book');
}

async function ownAnnotation(profileId: string, id: string): Promise<Annotation> {
  const [row] = await db
    .select()
    .from(annotations)
    .where(and(eq(annotations.id, id), eq(annotations.profileId, profileId)))
    .limit(1);
  if (!row) throw new NotFoundError('Annotation not found');
  return row;
}

/**
 * The reader's own notes in a book and/or on a document, oldest first.
 * @param profileId - The reader's profile ID
 * @param query - bookId and/or documentId
 * @returns Annotations
 */
export async function listAnnotations(profileId: string, query: AnnotationQuery): Promise<AnnotationDto[]> {
  const rows = await db
    .select()
    .from(annotations)
    .where(
      and(
        eq(annotations.profileId, profileId),
        query.bookId ? eq(annotations.bookId, query.bookId) : undefined,
        query.documentId ? eq(annotations.documentId, query.documentId) : undefined
      )
    )
    .orderBy(asc(annotations.createdAt));
  return rows.map(toDto);
}

/**
 * Create a note in a book and/or on a document the reader can see.
 * @param profileId - The reader's profile ID
 * @param data - Scope, anchor, text, color, section and board place
 * @returns Created annotation
 */
export async function createAnnotation(profileId: string, data: CreateAnnotationInput): Promise<AnnotationDto> {
  if (data.bookId) await assertReadableBook(profileId, data.bookId);
  if (data.documentId) await assertReadableDocument(profileId, data.documentId);
  if (data.bookId && data.documentId) await assertChapterOf(data.bookId, data.documentId);
  if (data.bookId && data.sectionId) await assertSectionOf(data.bookId, data.sectionId);

  const now = new Date();
  const [row] = await db
    .insert(annotations)
    .values({
      id: createId(),
      profileId,
      bookId: data.bookId ?? null,
      documentId: data.documentId ?? null,
      sectionId: data.sectionId ?? null,
      anchor: data.anchor ?? null,
      text: data.text ?? '',
      color: data.color ?? null,
      boardX: data.board?.x ?? null,
      boardY: data.board?.y ?? null,
      boardW: data.size?.w ?? null,
      boardH: data.size?.h ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return toDto(row!);
}

/**
 * Update the reader's own note. Moving it on the board doesn't bump updatedAt.
 * @param profileId - The reader's profile ID
 * @param id - Annotation ID
 * @param data - Fields to change
 * @returns Updated annotation
 */
export async function updateAnnotation(
  profileId: string,
  id: string,
  data: UpdateAnnotationInput
): Promise<AnnotationDto> {
  const current = await ownAnnotation(profileId, id);
  if (data.sectionId) {
    if (!current.bookId) throw new ValidationError('A section needs the note to belong to a book');
    await assertSectionOf(current.bookId, data.sectionId);
  }
  if (data.anchor && !current.documentId) {
    throw new ValidationError('A marked passage needs the note to belong to a document');
  }

  const updates: Partial<Annotation> = {};
  if (data.sectionId !== undefined) updates.sectionId = data.sectionId;
  if (data.anchor !== undefined) updates.anchor = data.anchor;
  if (data.text !== undefined) updates.text = data.text;
  if (data.color !== undefined) updates.color = data.color;
  if (data.board !== undefined) {
    updates.boardX = data.board?.x ?? null;
    updates.boardY = data.board?.y ?? null;
  }
  if (data.size !== undefined) {
    updates.boardW = data.size?.w ?? null;
    updates.boardH = data.size?.h ?? null;
  }
  const edited = ['sectionId', 'anchor', 'text', 'color'].some((k) => k in updates);
  if (edited) updates.updatedAt = new Date();
  if (Object.keys(updates).length === 0) return toDto(current);

  const [row] = await db.update(annotations).set(updates).where(eq(annotations.id, id)).returning();
  return toDto(row!);
}

/**
 * Delete the reader's own note.
 * @param profileId - The reader's profile ID
 * @param id - Annotation ID
 */
export async function deleteAnnotation(profileId: string, id: string): Promise<void> {
  await ownAnnotation(profileId, id);
  await db.delete(annotations).where(eq(annotations.id, id));
}
