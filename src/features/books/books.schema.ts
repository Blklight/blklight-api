import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, jsonb, integer, boolean, unique, check } from 'drizzle-orm/pg-core';
import { profiles } from '../profiles/profiles.schema';
import { documents } from '../documents/documents.schema';
import { categories } from '../categories/categories.schema';
import { tags } from '../tags/tags.schema';

/** The book's typeface, in the reader and the editor. */
export const BOOK_FACES = ['serif', 'sans', 'mono'] as const;

export const books = pgTable('books', {
  id: text('id').primaryKey(),
  authorId: text('author_id').notNull().references(() => profiles.id),
  status: text('status').default('draft').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  coverImageUrl: text('cover_image_url'),
  coverStyle: jsonb('cover_style'),
  face: text('face').default('serif').notNull(),
  slug: text('slug').notNull(),
  toc: jsonb('toc'),
  authorship: jsonb('authorship'),
  /** First publication; kept when the book is unpublished and published again. */
  publishedAt: timestamp('published_at'),
  deletedAt: timestamp('deleted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  authorSlugUnique: unique().on(table.authorId, table.slug),
  faceCheck: check('books_face', sql`${table.face} in ('serif', 'sans', 'mono')`),
}));

/** What a section of the book is; front matter, the contents, chapters, back matter. */
export const SECTION_KINDS = [
  'dedication',
  'epigraph',
  'preface',
  'toc',
  'chapter',
  'afterword',
  'acknowledgements',
  'about',
] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

/**
 * The book's sections in reading order (the table keeps its old name). A
 * section holds its own text (`content`, TipTap JSON) or, for a chapter only,
 * points at a published document; the contents (`toc`) holds neither.
 */
export const bookChapters = pgTable('book_chapters', {
  id: text('id').primaryKey(),
  bookId: text('book_id').notNull().references(() => books.id),
  kind: text('kind').default('chapter').notNull(),
  title: text('title'),
  content: jsonb('content'),
  documentId: text('document_id').references(() => documents.id),
  position: integer('position').notNull(),
  introText: text('intro_text'),
  outroText: text('outro_text'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  bookDocumentUnique: unique().on(table.bookId, table.documentId),
  bookPositionUnique: unique().on(table.bookId, table.position),
  kindCheck: check(
    'book_chapters_kind',
    sql`${table.kind} IN ('dedication', 'epigraph', 'preface', 'toc', 'chapter', 'afterword', 'acknowledgements', 'about')
      AND (${table.documentId} IS NULL OR (${table.kind} = 'chapter' AND ${table.content} IS NULL))
      AND (${table.kind} <> 'toc' OR ${table.content} IS NULL)`
  ),
}));

export const bookCategory = pgTable('book_category', {
  bookId: text('book_id').primaryKey().references(() => books.id),
  categoryId: text('category_id').notNull().references(() => categories.id),
});

export const bookTags = pgTable('book_tags', {
  bookId: text('book_id').notNull().references(() => books.id),
  tagId: text('tag_id').notNull().references(() => tags.id),
}, (table) => ({
  bookTagUnique: unique().on(table.bookId, table.tagId),
}));

export const bookProgress = pgTable('book_progress', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  bookId: text('book_id').notNull().references(() => books.id),
  lastChapterId: text('last_chapter_id').references(() => bookChapters.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  profileBookUnique: unique().on(table.profileId, table.bookId),
}));

export const bookChapterProgress = pgTable('book_chapter_progress', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  chapterId: text('chapter_id').notNull().references(() => bookChapters.id),
  isRead: boolean('is_read').default(false).notNull(),
  readAt: timestamp('read_at'),
}, (table) => ({
  profileChapterUnique: unique().on(table.profileId, table.chapterId),
}));

export type Book = typeof books.$inferSelect;
export type NewBook = typeof books.$inferInsert;
export type BookChapter = typeof bookChapters.$inferSelect;
export type NewBookChapter = typeof bookChapters.$inferInsert;
export type BookProgress = typeof bookProgress.$inferSelect;
export type NewBookProgress = typeof bookProgress.$inferInsert;
export type BookChapterProgress = typeof bookChapterProgress.$inferSelect;
export type NewBookChapterProgress = typeof bookChapterProgress.$inferInsert;
