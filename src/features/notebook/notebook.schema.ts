import { pgTable, text, timestamp, integer, index, type AnyPgColumn } from 'drizzle-orm/pg-core';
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

export type NotebookPage = typeof notebookPages.$inferSelect;
