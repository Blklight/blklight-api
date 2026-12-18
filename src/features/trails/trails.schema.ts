import { pgTable, text, timestamp, jsonb, integer, boolean, unique, index } from 'drizzle-orm/pg-core';
import { profiles } from '../profiles/profiles.schema';
import { documents } from '../documents/documents.schema';
import { categories } from '../categories/categories.schema';

/**
 * A study trail (the dossier): the author's published documents filed under
 * tabs, read in order with per-document progress. Books (continuous reading)
 * live in their own tables.
 */
export const trails = pgTable('trails', {
  id: text('id').primaryKey(),
  authorId: text('author_id').notNull().references(() => profiles.id),
  status: text('status').default('draft').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  /** Printed on the dossier cover (e.g. TRL-004): numbered per author by the service, never typed. */
  code: text('code'),
  slug: text('slug').notNull(),
  authorship: jsonb('authorship'),
  deletedAt: timestamp('deleted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  authorSlugUnique: unique('trails_author_slug_unique').on(table.authorId, table.slug),
}));

export const trailCategories = pgTable('trail_categories', {
  trailId: text('trail_id').primaryKey().references(() => trails.id, { onDelete: 'cascade' }),
  categoryId: text('category_id').notNull().references(() => categories.id),
});

/** The trail's tabs (dossier dividers). */
export const trailSections = pgTable('trail_sections', {
  id: text('id').primaryKey(),
  trailId: text('trail_id').notNull().references(() => trails.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  color: text('color'),
  position: integer('position').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  trailIdx: index('trail_sections_trail_id_idx').on(table.trailId),
}));

/** A document in the trail, in reading order, filed under a tab or none. */
export const trailItems = pgTable('trail_items', {
  id: text('id').primaryKey(),
  trailId: text('trail_id').notNull().references(() => trails.id, { onDelete: 'cascade' }),
  documentId: text('document_id').notNull().references(() => documents.id),
  sectionId: text('section_id').references(() => trailSections.id, { onDelete: 'set null' }),
  position: integer('position').notNull(),
  /** The trail's own note about the document. */
  introText: text('intro_text'),
  /** The author's sticker on the sheet; see `trailStampSchema`. */
  stamp: text('stamp'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  trailDocumentUnique: unique('trail_items_trail_document_unique').on(table.trailId, table.documentId),
  trailPositionUnique: unique('trail_items_trail_position_unique').on(table.trailId, table.position),
}));

/** Where a reader stopped in a trail. */
export const trailProgress = pgTable('trail_progress', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  trailId: text('trail_id').notNull().references(() => trails.id, { onDelete: 'cascade' }),
  lastItemId: text('last_item_id').references(() => trailItems.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  profileTrailUnique: unique('trail_progress_profile_trail_unique').on(table.profileId, table.trailId),
}));

/** Documents a reader has read in a trail. */
export const trailItemProgress = pgTable('trail_item_progress', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  itemId: text('item_id').notNull().references(() => trailItems.id, { onDelete: 'cascade' }),
  isRead: boolean('is_read').default(false).notNull(),
  readAt: timestamp('read_at'),
}, (table) => ({
  profileItemUnique: unique('trail_item_progress_profile_item_unique').on(table.profileId, table.itemId),
}));

export type Trail = typeof trails.$inferSelect;
export type TrailSection = typeof trailSections.$inferSelect;
export type TrailItem = typeof trailItems.$inferSelect;
