import { eq, and, isNull, desc, count, inArray, sql, type SQL } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import {
  books,
  bookChapters,
  bookCategory,
  bookTags,
  bookProgress,
  bookChapterProgress,
  BookProgress,
} from './books.schema';
import { profiles } from '../profiles/profiles.schema';
import { documents, documentTypes } from '../documents/documents.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { categories } from '../categories/categories.schema';
import { tags as tagsTable } from '../tags/tags.schema';
import { users } from '../auth/auth.schema';
import { NotFoundError } from '../../utils/errors';
import { encodeCursor, decodeCursor } from '../../utils/cursor';
import { matchUsername } from '../../utils/username';
import type { Authorship, BookCard } from './books.service';

/**
 * Books signed before userHash left Authorship still store it in jsonb; drop
 * it on read so it never reaches a reader.
 * @param authorship - Stored authorship jsonb (null until the book is published)
 * @returns Authorship without userHash, or null
 */
/** Chapters among a book's sections (front and back matter don't count). */
export const chapterCount = sql<number>`count(${bookChapters.id}) filter (where ${bookChapters.kind} = 'chapter')`;

function stripLegacyUserHash(authorship: unknown): Authorship | null {
  if (!authorship) return null;
  const { userHash: _userHash, ...rest } = authorship as Authorship & { userHash?: string };
  return rest;
}

export async function getBookTags(bookId: string): Promise<{ id: string; name: string; slug: string }[]> {
  const results = await db
    .select({
      id: tagsTable.id,
      name: tagsTable.name,
      slug: tagsTable.slug,
    })
    .from(bookTags)
    .innerJoin(tagsTable, eq(bookTags.tagId, tagsTable.id))
    .where(eq(bookTags.bookId, bookId));

  return results;
}

export interface BookFeedParams {
  cursor?: string;
  limit?: number;
  category?: string;
  tag?: string;
  q?: string;
  sort?: 'recent' | 'popular';
}

export interface BookFeedResult {
  items: BookCard[];
  nextCursor: string | null;
  total: number;
}

/**
 * Get public feed of published books with cursor-based pagination.
 * @param params - Feed parameters
 * @returns Feed result with items, nextCursor, and total
 */
export async function getPublicBookFeed(params: BookFeedParams): Promise<BookFeedResult> {
  const limit = Math.min(params.limit ?? 20, 50);
  const conditions: ReturnType<typeof eq>[] = [];

  conditions.push(eq(books.status, 'published'));
  conditions.push(isNull(books.deletedAt));

  if (params.cursor) {
    const { timestamp: publishedAt, id } = decodeCursor(params.cursor);
    conditions.push(sql`${books.updatedAt} < ${publishedAt}`);
  }

  let results = await db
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
      coverStyle: books.coverStyle,
      face: books.face,
      chapterCount: chapterCount,
    })
    .from(books)
    .innerJoin(profiles, eq(books.authorId, profiles.id))
    .leftJoin(bookChapters, eq(books.id, bookChapters.bookId))
    .where(and(...conditions))
    .groupBy(books.id, profiles.id)
    .orderBy(desc(books.updatedAt), desc(books.id))
    .limit(limit + 1);

  if (params.q) {
    const pattern = `%${params.q}%`;
    results = await db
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
        coverStyle: books.coverStyle,
        face: books.face,
      chapterCount: chapterCount,
      })
      .from(books)
      .innerJoin(profiles, eq(books.authorId, profiles.id))
      .leftJoin(bookChapters, eq(books.id, bookChapters.bookId))
      .where(
        and(
          ...conditions,
          sql`(${books.title} ILIKE ${pattern} OR ${books.description} ILIKE ${pattern})`
        )
      )
      .groupBy(books.id, profiles.id)
      .orderBy(desc(books.updatedAt), desc(books.id))
      .limit(limit + 1);
  }

  const hasMore = results.length > limit;
  if (hasMore) {
    results.pop();
  }

  const items: BookCard[] = [];
  for (const r of results) {
    const [cat] = await db
      .select({ id: categories.id, name: categories.name, slug: categories.slug })
      .from(bookCategory)
      .innerJoin(categories, eq(bookCategory.categoryId, categories.id))
      .where(eq(bookCategory.bookId, r.id))
      .limit(1);

    const tags = await getBookTags(r.id);

    items.push({
      id: r.id,
      title: r.title,
      description: r.description,
      coverImageUrl: r.coverImageUrl,
      coverStyle: r.coverStyle,
      face: r.face,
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

  const lastResult = results[results.length - 1];
  const nextCursor = hasMore && lastResult
    ? encodeCursor(lastResult.updatedAt, lastResult.id)
    : null;

  const totalResult = await db
    .select({ count: count() })
    .from(books)
    .innerJoin(profiles, eq(books.authorId, profiles.id))
    .where(and(...conditions));

  const total = Number(totalResult[0]?.count ?? 0);

  return { items, nextCursor, total };
}

export interface BookFull {
  id: string;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  coverStyle: unknown;
  face: string;
  slug: string;
  status: string;
  author: {
    username: string;
    displayName: string | null;
    avatarUrl: string | null;
  };
  category: { id: string; name: string; slug: string } | null;
  tags: { id: string; name: string; slug: string }[];
  toc: unknown;
  authorship: Authorship | null;
  /** First publication; null while the book was never published. */
  publishedAt: Date | null;
  /** The latest change to the book or any of its sections. */
  updatedAt: Date;
  /** The book's sections in reading order (named for the chapters they began as). */
  chapters: {
    id: string;
    kind: string;
    title: string | null;
    /** The section's own text (TipTap JSON); null for a linked chapter and the contents. */
    content: unknown;
    position: number;
    introText: string | null;
    outroText: string | null;
    /** Only a chapter that points at a published document has one. */
    document: {
      id: string;
      title: string;
      abstract: string | null;
      slug: string;
      typeName: string;
      publishedAt: Date | null;
      author: {
        username: string;
        displayName: string | null;
        avatarUrl: string | null;
      };
      authorship: Authorship | null;
    } | null;
    progress?: {
      isRead: boolean;
      readAt: Date | null;
    };
  }[];
  progress?: {
    lastChapterId: string | null;
  };
}

export interface ShelfBook {
  id: string;
  title: string;
  description: string | null;
  slug: string;
  coverImageUrl: string | null;
  coverStyle: unknown;
  face: string;
  chapterCount: number;
  category: { name: string; slug: string } | null;
  /** The signed-in reader's progress: chapters read and where they stopped. */
  progress?: { read: number; lastChapterId: string | null };
  updatedAt: Date;
}

/**
 * An author's published books, for their shelf. A private author's shelf is
 * a 404 for anyone but them and accepted followers.
 * @param username - The author's username
 * @param profileId - The viewer's profile ID, when signed in
 */
export async function listAuthorBooks(
  username: string,
  profileId?: string
): Promise<{ author: BookFull['author']; books: ShelfBook[] }> {
  const [author] = await db
    .select({ id: profiles.id, username: profiles.username, displayName: profiles.displayName, avatarUrl: profiles.avatarUrl, isPrivate: profiles.isPrivate })
    .from(profiles)
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(and(matchUsername(profiles.username, username), isNull(profiles.deletedAt), isNull(users.deletedAt)))
    .limit(1);
  if (!author || !(await canViewAuthor(author.id, author.isPrivate, profileId))) {
    throw new NotFoundError('Profile not found');
  }
  const rows = await db
    .select({
      id: books.id,
      title: books.title,
      description: books.description,
      slug: books.slug,
      coverImageUrl: books.coverImageUrl,
      updatedAt: books.updatedAt,
      categoryName: categories.name,
      categorySlug: categories.slug,
      coverStyle: books.coverStyle,
      face: books.face,
      chapterCount: sql<number>`(select count(*)::int from book_chapters bc left join documents d on d.id = bc.document_id where bc.book_id = "books"."id" and bc.kind = 'chapter' and (bc.document_id is null or (d.status = 'published' and d.deleted_at is null)))`,
    })
    .from(books)
    .leftJoin(bookCategory, eq(bookCategory.bookId, books.id))
    .leftJoin(categories, eq(bookCategory.categoryId, categories.id))
    .where(and(eq(books.authorId, author.id), eq(books.status, 'published'), isNull(books.deletedAt)))
    .orderBy(desc(books.updatedAt));
  const ids = rows.map((r) => r.id);

  const progress = new Map<string, { read: number; lastChapterId: string | null }>();
  if (profileId && ids.length) {
    const reads = await db
      .select({ bookId: bookChapters.bookId, read: sql<number>`count(*)::int` })
      .from(bookChapterProgress)
      .innerJoin(bookChapters, eq(bookChapterProgress.chapterId, bookChapters.id))
      .where(and(eq(bookChapterProgress.profileId, profileId), eq(bookChapterProgress.isRead, true), inArray(bookChapters.bookId, ids)))
      .groupBy(bookChapters.bookId);
    const lasts = await db
      .select({ bookId: bookProgress.bookId, lastChapterId: bookProgress.lastChapterId })
      .from(bookProgress)
      .where(and(eq(bookProgress.profileId, profileId), inArray(bookProgress.bookId, ids)));
    for (const id of ids) {
      const read = reads.find((r) => r.bookId === id)?.read ?? 0;
      const lastChapterId = lasts.find((l) => l.bookId === id)?.lastChapterId ?? null;
      if (read || lastChapterId) progress.set(id, { read, lastChapterId });
    }
  }

  return {
    author: { username: author.username, displayName: author.displayName, avatarUrl: author.avatarUrl },
    books: rows.map(({ categoryName, categorySlug, ...r }) => ({
      ...r,
      category: categoryName && categorySlug ? { name: categoryName, slug: categorySlug } : null,
      progress: progress.get(r.id),
    })),
  };
}

/**
 * Get a full public book by username and slug.
 * @param username - The author's username
 * @param slug - The book's slug
 * @param profileId - The reader's profile ID; absent for an anonymous reader (no progress)
 * @returns Full book with chapters and progress
 */
export function getPublicBook(username: string, slug: string, profileId?: string): Promise<BookFull> {
  return loadBookFull(
    and(matchUsername(profiles.username, username), eq(books.slug, slug), eq(books.status, 'published')),
    profileId
  );
}

/**
 * The author's own book, draft or published, in the same shape as the public read (for the trail editor).
 * @param authorId - The author's profile ID
 * @param id - Book ID
 * @returns Full book; NotFound for a missing book or someone else's
 */
export function getOwnBook(authorId: string, id: string): Promise<BookFull> {
  return loadBookFull(and(eq(books.id, id), eq(books.authorId, authorId)), authorId);
}

async function loadBookFull(match: SQL | undefined, profileId?: string): Promise<BookFull> {
  const [book] = await db
    .select({
      id: books.id,
      title: books.title,
      description: books.description,
      coverImageUrl: books.coverImageUrl,
      coverStyle: books.coverStyle,
      face: books.face,
      slug: books.slug,
      status: books.status,
      username: profiles.username,
      displayName: profiles.displayName,
      avatarUrl: profiles.avatarUrl,
      authorship: books.authorship,
      publishedAt: books.publishedAt,
      updatedAt: books.updatedAt,
      toc: books.toc,
      authorId: profiles.id,
      authorIsPrivate: profiles.isPrivate,
    })
    .from(books)
    .innerJoin(profiles, eq(books.authorId, profiles.id))
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(
      and(
        match,
        isNull(books.deletedAt),
        isNull(profiles.deletedAt),
        isNull(users.deletedAt)
      )
    )
    .limit(1);

  // Same privacy rule as documents: a private author's book is a 404 for anyone but them and accepted followers.
  if (!book || !(await canViewAuthor(book.authorId, book.authorIsPrivate, profileId))) {
    throw new NotFoundError('Book not found');
  }

  const [cat] = await db
    .select({ id: categories.id, name: categories.name, slug: categories.slug })
    .from(bookCategory)
    .innerJoin(categories, eq(bookCategory.categoryId, categories.id))
    .where(eq(bookCategory.bookId, book.id))
    .limit(1);

  const tags = await getBookTags(book.id);

  const chapters = await db
    .select({
      id: bookChapters.id,
      kind: bookChapters.kind,
      title: bookChapters.title,
      content: bookChapters.content,
      position: bookChapters.position,
      introText: bookChapters.introText,
      outroText: bookChapters.outroText,
      updatedAt: bookChapters.updatedAt,
      documentId: documents.id,
      documentTitle: documents.title,
      documentAbstract: documents.abstract,
      documentSlug: documents.slug,
      documentType: documentTypes.name,
      documentPublishedAt: documents.publishedAt,
      documentAuthorship: documents.authorship,
      authorUsername: profiles.username,
      authorDisplayName: profiles.displayName,
      authorAvatarUrl: profiles.avatarUrl,
    })
    .from(bookChapters)
    .leftJoin(documents, eq(bookChapters.documentId, documents.id))
    .leftJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .leftJoin(profiles, eq(documents.authorId, profiles.id))
    // A chapter whose document was unpublished or deleted drops out of the public book.
    .where(
      and(
        eq(bookChapters.bookId, book.id),
        sql`(${bookChapters.documentId} IS NULL OR (${documents.status} = 'published' AND ${documents.deletedAt} IS NULL))`
      )
    )
    .orderBy(bookChapters.position);

  let userProgress: BookProgress | null = null;
  if (profileId) {
    const [bp] = await db
      .select()
      .from(bookProgress)
      .where(and(eq(bookProgress.bookId, book.id), eq(bookProgress.profileId, profileId)))
      .limit(1);
    userProgress = bp ?? null;
  }

  const chapterProgressMap = new Map<string, { isRead: boolean; readAt: Date | null }>();
  if (profileId && chapters.length > 0) {
    const chapterIds = chapters.map((c) => c.id);
    const progressRows = await db
      .select()
      .from(bookChapterProgress)
      .where(
        and(
          eq(bookChapterProgress.profileId, profileId),
          sql`${bookChapterProgress.chapterId} IN (${sql.join(chapterIds.map((id) => sql`${id}`), sql`, `)})`
        )
      );

    for (const row of progressRows) {
      chapterProgressMap.set(row.chapterId, {
        isRead: row.isRead,
        readAt: row.readAt,
      });
    }
  }

  const result: BookFull = {
    id: book.id,
    title: book.title,
    description: book.description,
    coverImageUrl: book.coverImageUrl,
    coverStyle: book.coverStyle,
    face: book.face,
    slug: book.slug,
    status: book.status,
    author: {
      username: book.username,
      displayName: book.displayName,
      avatarUrl: book.avatarUrl,
    },
    category: cat ?? null,
    tags,
    toc: book.toc,
    authorship: stripLegacyUserHash(book.authorship),
    publishedAt: book.publishedAt,
    updatedAt: chapters.reduce(
      (latest, c) => (c.updatedAt > latest ? c.updatedAt : latest),
      book.updatedAt
    ),
    chapters: chapters.map((c) => ({
      id: c.id,
      kind: c.kind,
      title: c.title,
      content: c.content,
      position: c.position,
      introText: c.introText,
      outroText: c.outroText,
      document: c.documentId
        ? {
            id: c.documentId,
            title: c.documentTitle!,
            abstract: c.documentAbstract,
            slug: c.documentSlug!,
            typeName: c.documentType!,
            publishedAt: c.documentPublishedAt,
            author: {
              username: c.authorUsername!,
              displayName: c.authorDisplayName,
              avatarUrl: c.authorAvatarUrl,
            },
            authorship: stripLegacyUserHash(c.documentAuthorship),
          }
        : null,
      progress: chapterProgressMap.get(c.id),
    })),
    progress: userProgress
      ? { lastChapterId: userProgress.lastChapterId }
      : undefined,
  };

  return result;
}

/**
 * Update reading progress for a user on a book.
 * @param profileId - The profile ID
 * @param bookId - Book ID
 * @param chapterId - Chapter ID that was read
 */
export async function updateProgress(profileId: string, bookId: string, chapterId: string): Promise<void> {
  const [book] = await db
    .select({ id: books.id })
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.status, 'published'), isNull(books.deletedAt)))
    .limit(1);

  if (!book) {
    throw new NotFoundError('Book not found');
  }

  const [chapter] = await db
    .select({ id: bookChapters.id })
    .from(bookChapters)
    .where(and(eq(bookChapters.id, chapterId), eq(bookChapters.bookId, bookId), eq(bookChapters.kind, 'chapter')))
    .limit(1);

  if (!chapter) {
    throw new NotFoundError('Chapter not found');
  }

  const now = new Date();

  await db.transaction(async (tx) => {
    const [existingProgress] = await tx
      .select()
      .from(bookProgress)
      .where(and(eq(bookProgress.profileId, profileId), eq(bookProgress.bookId, bookId)))
      .limit(1);

    if (existingProgress) {
      await tx
        .update(bookProgress)
        .set({ lastChapterId: chapterId, updatedAt: now })
        .where(eq(bookProgress.id, existingProgress.id));
    } else {
      await tx.insert(bookProgress).values({
        id: createId(),
        profileId,
        bookId,
        lastChapterId: chapterId,
        createdAt: now,
        updatedAt: now,
      });
    }

    const [existingChapterProgress] = await tx
      .select()
      .from(bookChapterProgress)
      .where(and(eq(bookChapterProgress.profileId, profileId), eq(bookChapterProgress.chapterId, chapterId)))
      .limit(1);

    if (existingChapterProgress) {
      await tx
        .update(bookChapterProgress)
        .set({ isRead: true, readAt: now })
        .where(eq(bookChapterProgress.id, existingChapterProgress.id));
    } else {
      await tx.insert(bookChapterProgress).values({
        id: createId(),
        profileId,
        chapterId,
        isRead: true,
        readAt: now,
      });
    }
  });
}
