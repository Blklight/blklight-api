import { pgTable, text, timestamp, jsonb, real, index } from 'drizzle-orm/pg-core';
import { profiles } from '../profiles/profiles.schema';
import { trails, trailSections } from '../trails/trails.schema';
import { documents } from '../documents/documents.schema';

/**
 * A reader's note: a marked passage and/or a comment, scoped to a trail (the
 * dossier) and/or a document, with its place on the notes board. Private to
 * its owner; `visibility` is reserved for shared notes later.
 */
export const annotations = pgTable('annotations', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  trailId: text('trail_id').references(() => trails.id, { onDelete: 'cascade' }),
  documentId: text('document_id').references(() => documents.id),
  /** Tab a loose note is filed under; notes on a document follow the document's. */
  sectionId: text('section_id').references(() => trailSections.id, { onDelete: 'set null' }),
  /** W3C text-quote selector: { exact, prefix, suffix }. */
  anchor: jsonb('anchor'),
  text: text('text').default('').notNull(),
  color: text('color'),
  boardX: real('board_x'),
  boardY: real('board_y'),
  boardW: real('board_w'),
  boardH: real('board_h'),
  visibility: text('visibility').default('private').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  profileTrailIdx: index('annotations_profile_id_trail_id_idx').on(table.profileId, table.trailId),
  profileDocumentIdx: index('annotations_profile_id_document_id_idx').on(table.profileId, table.documentId),
}));

export type Annotation = typeof annotations.$inferSelect;
export type NewAnnotation = typeof annotations.$inferInsert;
