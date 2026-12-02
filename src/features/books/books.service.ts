import { eq, and, isNull, desc, count, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import {
  books,
  bookChapters,
  bookSections,
  bookCategory,
  bookTags,
  bookChapterProgress,
  bookProgress,
  Book,
  NewBook,
  BookChapter,
  BookSection,
} from './books.schema';
import { profiles } from '../profiles/profiles.schema';
import { documents } from '../documents/documents.schema';
import { categories } from '../categories/categories.schema';
import { normalizeTag, upsertTags } from '../tags/tags.service';
import { signDocument } from '../signatures/signatures.service';
import { ValidationError, NotFoundError, ConflictError } from '../../utils/errors';
import { generateToc, ChapterWithDocument } from '../../utils/toc';
import type {
  CreateBookInput,
  UpdateBookInput,
  AddChapterInput,
  UpdateChapterInput,
  ReorderChaptersInput,
  UpdateTocInput,
  CreateSectionInput,
  UpdateSectionInput,
} from './books.zod';
import { getBookTags } from './books.read.service';

export interface Authorship {
  authorName: string;
  username: string;
  documentHash: string;
  publicIdentifier: string;
  hmac: string;
  signedAt: string;
}

function generateSlug(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 100);
}

async function ensureUniqueBookSlug(authorId: string, slug: string, excludeId?: string): Promise<string> {
  let finalSlug = slug;
  let counter = 1;

  while (true) {
    const conditions = [
      eq(books.authorId, authorId),
      eq(books.slug, finalSlug),
    ];

    if (excludeId) {
      conditions.push(eq(books.id, excludeId));
    }

    const existing = await db
      .select({ id: books.id })
      .from(books)
      .where(and(...conditions))
      .limit(1);

    if (existing.length === 0) {
      return finalSlug;
    }

    finalSlug = `${slug}-${counter}`;
    counter++;
  }
}

async function setBookCategory(bookId: string, categoryId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(bookCategory)
      .where(eq(bookCategory.bookId, bookId));

    await tx.insert(bookCategory).values({
      bookId,
      categoryId,
    });
  });
}

async function removeBookCategory(bookId: string): Promise<void> {
  await db
    .delete(bookCategory)
    .where(eq(bookCategory.bookId, bookId));
}

async function setBookTags(bookId: string, tagNames: string[]): Promise<void> {
  const uniqueNames = [...new Set(tagNames.map((n) => normalizeTag(n)))];
  const tagRecords = await upsertTags(uniqueNames);

  await db.transaction(async (tx) => {
    await tx
      .delete(bookTags)
      .where(eq(bookTags.bookId, bookId));

    for (const tag of tagRecords) {
      await tx.insert(bookTags).values({
        bookId,
        tagId: tag.id,
      });
    }
  });
}

async function removeBookTags(bookId: string): Promise<void> {
  await db
    .delete(bookTags)
    .where(eq(bookTags.bookId, bookId));
}


async function getBookCategory(bookId: string): Promise<{ id: string; name: string; slug: string } | null> {
  const [docCat] = await db
    .select({
      id: categories.id,
      name: categories.name,
      slug: categories.slug,
    })
    .from(bookCategory)
    .innerJoin(categories, eq(bookCategory.categoryId, categories.id))
    .where(eq(bookCategory.bookId, bookId))
    .limit(1);

  return docCat ?? null;
}

async function regenerateToc(bookId: string): Promise<void> {
  const chapters = await db
    .select({
      id: bookChapters.id,
      documentId: bookChapters.documentId,
      position: bookChapters.position,
      introText: bookChapters.introText,
      outroText: bookChapters.outroText,
      documentTitle: documents.title,
      documentContent: documents.content,
    })
    .from(bookChapters)
    .innerJoin(documents, eq(bookChapters.documentId, documents.id))
    .where(eq(bookChapters.bookId, bookId))
    .orderBy(bookChapters.position);

  const tocChapters: ChapterWithDocument[] = chapters.map((c) => ({
    id: c.id,
    documentId: c.documentId,
    position: c.position,
    introText: c.introText,
    outroText: c.outroText,
    document: {
      id: c.documentId,
      title: c.documentTitle,
      content: c.documentContent as ChapterWithDocument['document']['content'],
    },
  }));

  const toc = generateToc(tocChapters);

  await db
    .update(books)
    .set({ toc, updatedAt: new Date() })
    .where(eq(books.id, bookId));
}

/**
 * Create a new book.
 * @param authorId - The author's profile ID
 * @param data - Book creation data
 * @returns Created book
 */
export async function createBook(authorId: string, data: CreateBookInput): Promise<Book> {
  const baseSlug = data.slug ?? generateSlug(data.title);
  const slug = await ensureUniqueBookSlug(authorId, baseSlug);
  const now = new Date();
  const bookId = createId();

  const [book] = await db
    .insert(books)
    .values({
      id: bookId,
      authorId,
      title: data.title,
      description: data.description ?? null,
      coverImageUrl: data.coverImageUrl ?? null,
      code: data.code ?? null,
      slug,
      status: 'draft',
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  if (data.categoryId) {
    await setBookCategory(bookId, data.categoryId);
  }

  if (data.tags && data.tags.length > 0) {
    await setBookTags(bookId, data.tags);
  }

  return book!;
}

/**
 * Update a book.
 * @param authorId - The author's profile ID
 * @param id - Book ID
 * @param data - Fields to update
 * @returns Updated book
 */
export async function updateBook(authorId: string, id: string, data: UpdateBookInput): Promise<Book> {
  const [existing] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, id), isNull(books.deletedAt)))
    .limit(1);

  if (!existing || existing.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }

  const updates: Partial<NewBook> = { updatedAt: new Date() };

  if (data.title !== undefined) {
    updates.title = data.title;
    if (data.slug === undefined && existing.status !== 'published') {
      updates.slug = await ensureUniqueBookSlug(authorId, generateSlug(data.title), id);
    }
  }

  if (data.slug !== undefined) {
    updates.slug = await ensureUniqueBookSlug(authorId, data.slug, id);
  }

  if (data.description !== undefined) {
    updates.description = data.description;
  }

  if (data.coverImageUrl !== undefined) {
    updates.coverImageUrl = data.coverImageUrl;
  }

  if (data.code !== undefined) {
    updates.code = data.code;
  }

  await db
    .update(books)
    .set(updates)
    .where(eq(books.id, id));

  if (data.categoryId !== undefined) {
    if (data.categoryId) {
      await setBookCategory(id, data.categoryId);
    } else {
      await removeBookCategory(id);
    }
  }

  if (data.tags !== undefined) {
    if (data.tags.length > 0) {
      await setBookTags(id, data.tags);
    } else {
      await removeBookTags(id);
    }
  }

  const [updated] = await db
    .select()
    .from(books)
    .where(eq(books.id, id))
    .limit(1);

  return updated!;
}

/**
 * Publish a book.
 * @param authorId - The author's profile ID
 * @param id - Book ID
 * @returns Published book with authorship
 */
export async function publishBook(authorId: string, id: string): Promise<Book> {
  const [existing] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, id), isNull(books.deletedAt)))
    .limit(1);

  if (!existing || existing.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }

  if (existing.status === 'published') {
    throw new ValidationError('Book is already published');
  }

  const chapters = await db
    .select({ id: bookChapters.id })
    .from(bookChapters)
    .where(eq(bookChapters.bookId, id))
    .limit(1);

  if (chapters.length === 0) {
    throw new ValidationError('At least one chapter is required to publish');
  }

  const cat = await getBookCategory(id);
  if (!cat) {
    throw new ValidationError('A category is required to publish a book');
  }

  const profileResult = await db
    .select()
    .from(profiles)
    .where(eq(profiles.id, authorId))
    .limit(1);

  if (profileResult.length === 0) {
    throw new NotFoundError('Profile not found');
  }

  const profile = profileResult[0]!;

  if (existing.toc === null) {
    await regenerateToc(id);
  }

  const [updatedBook] = await db
    .select()
    .from(books)
    .where(eq(books.id, id))
    .limit(1);

  const bookToSign = updatedBook!;
  const contentString = JSON.stringify({
    title: bookToSign.title,
    description: bookToSign.description,
    author: profile.username,
  });

  const signed = await signDocument(profile.userId, contentString);

  const authorship: Authorship = {
    authorName: profile.displayName ?? profile.username,
    username: profile.username,
    documentHash: signed.documentHash,
    publicIdentifier: signed.publicIdentifier,
    hmac: signed.signature,
    signedAt: new Date().toISOString(),
  };

  const now = new Date();
  await db
    .update(books)
    .set({
      status: 'published',
      authorship,
      updatedAt: now,
    })
    .where(eq(books.id, id));

  const [finalBook] = await db
    .select()
    .from(books)
    .where(eq(books.id, id))
    .limit(1);

  return finalBook!;
}

/**
 * Soft delete a book.
 * @param authorId - The author's profile ID
 * @param id - Book ID
 */
export async function softDeleteBook(authorId: string, id: string): Promise<void> {
  const [existing] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, id), isNull(books.deletedAt)))
    .limit(1);

  if (!existing || existing.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }

  await db
    .update(books)
    .set({ deletedAt: new Date() })
    .where(eq(books.id, id));
}

export interface BookCard {
  id: string;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  slug: string;
  status: string;
  author: {
    username: string;
    displayName: string | null;
    avatarUrl: string | null;
  };
  chapterCount: number;
  category: { id: string; name: string; slug: string } | null;
  tags: { id: string; name: string; slug: string }[];
  updatedAt: Date;
  createdAt: Date;
}

/**
 * Get all books for an author.
 * @param authorId - The author's profile ID
 * @returns Array of book cards
 */
export async function getMyBooks(authorId: string): Promise<BookCard[]> {
  const results = await db
    .select({
      id: books.id,
      title: books.title,
      description: books.description,
      coverImageUrl: books.coverImageUrl,
      slug: books.slug,
      status: books.status,
      username: profiles.username,
      displayName: profiles.displayName,
      avatarUrl: profiles.avatarUrl,
      updatedAt: books.updatedAt,
      createdAt: books.createdAt,
      chapterCount: count(bookChapters.id),
    })
    .from(books)
    .innerJoin(profiles, eq(books.authorId, profiles.id))
    .leftJoin(bookChapters, eq(books.id, bookChapters.bookId))
    .where(and(eq(books.authorId, authorId), isNull(books.deletedAt)))
    .groupBy(books.id, profiles.id)
    .orderBy(desc(books.updatedAt));

  const cards: BookCard[] = [];
  for (const r of results) {
    const [cat] = await db
      .select({ id: categories.id, name: categories.name, slug: categories.slug })
      .from(bookCategory)
      .innerJoin(categories, eq(bookCategory.categoryId, categories.id))
      .where(eq(bookCategory.bookId, r.id))
      .limit(1);

    const tags = await getBookTags(r.id);

    cards.push({
      id: r.id,
      title: r.title,
      description: r.description,
      coverImageUrl: r.coverImageUrl,
      slug: r.slug,
      status: r.status,
      author: {
        username: r.username,
        displayName: r.displayName,
        avatarUrl: r.avatarUrl,
      },
      chapterCount: Number(r.chapterCount ?? 0),
      category: cat ?? null,
      tags,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
    });
  }

  return cards;
}

/**
 * Add a chapter to a book.
 * @param authorId - The author's profile ID
 * @param bookId - Book ID
 * @param data - Chapter data
 * @returns Created chapter
 */
export async function addChapter(authorId: string, bookId: string, data: AddChapterInput): Promise<BookChapter> {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), isNull(books.deletedAt)))
    .limit(1);

  if (!book || book.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }

  const [doc] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, data.documentId),
        eq(documents.status, 'published'),
        eq(documents.authorId, authorId),
        isNull(documents.deletedAt)
      )
    )
    .limit(1);

  if (!doc) {
    throw new ValidationError('Document not found, not published, or not owned by you');
  }

  const [existing] = await db
    .select({ id: bookChapters.id })
    .from(bookChapters)
    .where(and(eq(bookChapters.bookId, bookId), eq(bookChapters.documentId, data.documentId)))
    .limit(1);

  if (existing) {
    throw new ConflictError('Document is already a chapter in this book');
  }

  if (data.sectionId) {
    await assertSectionInBook(data.sectionId, bookId);
  }

  const now = new Date();
  const chapterId = createId();
  await db.transaction(async (tx) => {
    const order = await chapterOrder(tx, bookId);
    await renumberChapters(tx, bookId, order);
    await tx.insert(bookChapters).values({
      id: chapterId,
      bookId,
      documentId: data.documentId,
      position: order.length + 1,
      introText: data.introText ?? null,
      outroText: data.outroText ?? null,
      sectionId: data.sectionId ?? null,
      createdAt: now,
      updatedAt: now,
    });
    if (data.position !== undefined) {
      await renumberChapters(tx, bookId, moveTo([...order, chapterId], chapterId, data.position));
    }
  });

  const [chapter] = await db.select().from(bookChapters).where(eq(bookChapters.id, chapterId)).limit(1);

  await regenerateToc(bookId);

  return chapter!;
}

/**
 * Update a chapter.
 * @param authorId - The author's profile ID
 * @param chapterId - Chapter ID
 * @param data - Fields to update
 * @returns Updated chapter
 */
export async function updateChapter(
  authorId: string,
  chapterId: string,
  data: UpdateChapterInput
): Promise<BookChapter> {
  const [chapter] = await db
    .select()
    .from(bookChapters)
    .innerJoin(books, eq(bookChapters.bookId, books.id))
    .where(and(eq(bookChapters.id, chapterId), isNull(books.deletedAt)))
    .limit(1);

  if (!chapter || chapter.books.authorId !== authorId) {
    throw new NotFoundError('Chapter not found');
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };

  if (data.introText !== undefined) {
    updates.introText = data.introText;
  }

  if (data.outroText !== undefined) {
    updates.outroText = data.outroText;
  }

  if (data.sectionId !== undefined) {
    if (data.sectionId) {
      await assertSectionInBook(data.sectionId, chapter.book_chapters.bookId);
    }
    updates.sectionId = data.sectionId;
  }

  if (data.position !== undefined && data.position !== chapter.book_chapters.position) {
    const bookId = chapter.book_chapters.bookId;
    await db.transaction(async (tx) => {
      const order = await chapterOrder(tx, bookId);
      await renumberChapters(tx, bookId, moveTo(order, chapterId, data.position!));
      await tx.update(bookChapters).set(updates).where(eq(bookChapters.id, chapterId));
    });
    await regenerateToc(bookId);
    const [updated] = await db.select().from(bookChapters).where(eq(bookChapters.id, chapterId)).limit(1);
    return updated!;
  }

  await db
    .update(bookChapters)
    .set(updates)
    .where(eq(bookChapters.id, chapterId));

  const [updated] = await db
    .select()
    .from(bookChapters)
    .where(eq(bookChapters.id, chapterId))
    .limit(1);

  return updated!;
}

/**
 * Remove a chapter from a book.
 * @param authorId - The author's profile ID
 * @param chapterId - Chapter ID
 */
export async function removeChapter(authorId: string, chapterId: string): Promise<void> {
  const [chapter] = await db
    .select()
    .from(bookChapters)
    .innerJoin(books, eq(bookChapters.bookId, books.id))
    .where(and(eq(bookChapters.id, chapterId), isNull(books.deletedAt)))
    .limit(1);

  if (!chapter || chapter.books.authorId !== authorId) {
    throw new NotFoundError('Chapter not found');
  }

  const bookId = chapter.book_chapters.bookId;

  await db.transaction(async (tx) => {
    // Readers who stopped on this chapter just lose their bookmark, not the book's progress.
    await tx
      .update(bookProgress)
      .set({ lastChapterId: null })
      .where(eq(bookProgress.lastChapterId, chapterId));
    await tx
      .delete(bookChapterProgress)
      .where(eq(bookChapterProgress.chapterId, chapterId));

    await tx
      .delete(bookChapters)
      .where(eq(bookChapters.id, chapterId));

    await renumberChapters(tx, bookId, await chapterOrder(tx, bookId));
  });

  await regenerateToc(bookId);
}

/**
 * Reorder chapters in a book.
 * @param authorId - The author's profile ID
 * @param bookId - Book ID
 * @param data - Array of chapter id/position pairs
 */
export async function reorderChapters(authorId: string, bookId: string, data: ReorderChaptersInput): Promise<void> {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), isNull(books.deletedAt)))
    .limit(1);

  if (!book || book.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }

  const existing = await db
    .select({ id: bookChapters.id })
    .from(bookChapters)
    .where(eq(bookChapters.bookId, bookId));

  // The new order must name every chapter of the book exactly once.
  const ids = data.chapters.map((c) => c.id);
  const existingIds = new Set(existing.map((c) => c.id));
  if (ids.length !== existingIds.size || new Set(ids).size !== ids.length || ids.some((id) => !existingIds.has(id))) {
    throw new ValidationError('The order must list every chapter of the book once');
  }

  const order = [...data.chapters].sort((a, b) => a.position - b.position).map((c) => c.id);
  await db.transaction(async (tx) => {
    await renumberChapters(tx, bookId, order);
  });

  await regenerateToc(bookId);
}

/**
 * Update the table of contents manually.
 * @param authorId - The author's profile ID
 * @param bookId - Book ID
 * @param data - New TOC data
 * @returns Updated book
 */
export async function updateToc(authorId: string, bookId: string, data: UpdateTocInput): Promise<Book> {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), isNull(books.deletedAt)))
    .limit(1);

  if (!book || book.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }

  await db
    .update(books)
    .set({ toc: data.toc, updatedAt: new Date() })
    .where(eq(books.id, bookId));

  const [updated] = await db
    .select()
    .from(books)
    .where(eq(books.id, bookId))
    .limit(1);

  return updated!;
}

// Public reads (feed, public book) and reading progress live in
// books.read.service; re-exported so importers and test mocks keep one path.
export * from './books.read.service';

/** Throws unless the section exists and belongs to the book. */
async function assertSectionInBook(sectionId: string, bookId: string): Promise<void> {
  const [section] = await db
    .select({ id: bookSections.id })
    .from(bookSections)
    .where(and(eq(bookSections.id, sectionId), eq(bookSections.bookId, bookId)))
    .limit(1);
  if (!section) {
    throw new ValidationError('Section not found in this book');
  }
}

/** The author's live book, or NotFound (same answer for missing and not owned). */
async function ownBook(authorId: string, bookId: string): Promise<Book> {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), isNull(books.deletedAt)))
    .limit(1);
  if (!book || book.authorId !== authorId) {
    throw new NotFoundError('Book not found');
  }
  return book;
}

async function ownSection(authorId: string, bookId: string, sectionId: string): Promise<BookSection> {
  await ownBook(authorId, bookId);
  const [section] = await db
    .select()
    .from(bookSections)
    .where(and(eq(bookSections.id, sectionId), eq(bookSections.bookId, bookId)))
    .limit(1);
  if (!section) {
    throw new NotFoundError('Section not found');
  }
  return section;
}

/**
 * Add a section (tab) to a book, last unless a position is given.
 * @param authorId - The author's profile ID
 * @param bookId - Book ID
 * @param data - Title, color and optional position
 * @returns Created section
 */
export async function createSection(authorId: string, bookId: string, data: CreateSectionInput): Promise<BookSection> {
  await ownBook(authorId, bookId);
  let position = data.position;
  if (position === undefined) {
    const [maxPos] = await db
      .select({ max: sql<number>`MAX(${bookSections.position})` })
      .from(bookSections)
      .where(eq(bookSections.bookId, bookId));
    position = (maxPos?.max ?? 0) + 1;
  }
  const now = new Date();
  const [section] = await db
    .insert(bookSections)
    .values({
      id: createId(),
      bookId,
      title: data.title,
      color: data.color ?? null,
      position,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return section!;
}

/**
 * Update a section's title, color or position.
 * @param authorId - The author's profile ID
 * @param bookId - Book ID
 * @param sectionId - Section ID
 * @param data - Fields to update
 * @returns Updated section
 */
export async function updateSection(
  authorId: string,
  bookId: string,
  sectionId: string,
  data: UpdateSectionInput
): Promise<BookSection> {
  await ownSection(authorId, bookId, sectionId);
  const [section] = await db
    .update(bookSections)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(bookSections.id, sectionId))
    .returning();
  return section!;
}

/**
 * Remove a section. Its chapters stay in the book, without a section.
 * @param authorId - The author's profile ID
 * @param bookId - Book ID
 * @param sectionId - Section ID
 */
export async function deleteSection(authorId: string, bookId: string, sectionId: string): Promise<void> {
  await ownSection(authorId, bookId, sectionId);
  await db.delete(bookSections).where(eq(bookSections.id, sectionId));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The book's chapter ids in reading order. */
async function chapterOrder(tx: Tx, bookId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: bookChapters.id })
    .from(bookChapters)
    .where(eq(bookChapters.bookId, bookId))
    .orderBy(bookChapters.position, bookChapters.createdAt);
  return rows.map((r) => r.id);
}

/** `order` with `id` moved to 1-based `position` (clamped to the list). */
export function moveTo(order: string[], id: string, position: number): string[] {
  const rest = order.filter((x) => x !== id);
  const at = Math.min(Math.max(position - 1, 0), rest.length);
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/**
 * Writes positions 1..n in the given order. Two passes (all negative first,
 * then the final values) so the (book, position) unique constraint never sees
 * two chapters on one position mid-way, which a direct swap or shift would.
 */
async function renumberChapters(tx: Tx, bookId: string, order: string[]): Promise<void> {
  if (order.length === 0) return;
  await tx
    .update(bookChapters)
    .set({ position: sql`-${bookChapters.position}` })
    .where(eq(bookChapters.bookId, bookId));
  for (const [i, id] of order.entries()) {
    await tx
      .update(bookChapters)
      .set({ position: i + 1, updatedAt: new Date() })
      .where(eq(bookChapters.id, id));
  }
}
