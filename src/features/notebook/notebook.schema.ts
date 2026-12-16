import { pgTable, text, timestamp, integer, index, primaryKey, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { documents } from '../documents/documents.schema';

/**
 * The notebook tree: one row per private `page` document. The owner is the
 * document's author; sibling order is `position`, rewritten on every move.
 */
export const notebookPages = pgTable('notebook_pages', {
  documentId: text('document_id').primaryKey().references(() => documents.id, { onDelete: 'cascade' }),
  parentId: text('parent_id').references((): AnyPgColumn => notebookPages.documentId, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  archivedAt: timestamp('archived_at'),
}, (table) => ({
  parentIdx: index('notebook_pages_parent_id_idx').on(table.parentId),
}));

/** `[[links]]` between notebook pages, read from the body on every save. Both ends belong to the same author. */
export const documentLinks = pgTable('document_links', {
  fromId: text('from_id').notNull().references(() => documents.id, { onDelete: 'cascade' }),
  toId: text('to_id').notNull().references(() => documents.id, { onDelete: 'cascade' }),
}, (table) => ({
  pk: primaryKey({ columns: [table.fromId, table.toId] }),
  toIdx: index('document_links_to_id_idx').on(table.toId),
}));

export type NotebookPage = typeof notebookPages.$inferSelect;
