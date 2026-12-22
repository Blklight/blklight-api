import { index, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { documents } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';

/** One row per reader and poll. The poll itself (question, options) lives in the document's content. */
export const pollVotes = pgTable('poll_votes', {
  id: text('id').primaryKey(),
  documentId: text('document_id').notNull().references(() => documents.id),
  pollId: text('poll_id').notNull(),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  optionIds: text('option_ids').array().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  documentPollProfileUnique: unique().on(table.documentId, table.pollId, table.profileId),
  profileIdx: index('poll_votes_profile_id_idx').on(table.profileId),
}));
