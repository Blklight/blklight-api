import { index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { documents } from '../documents/documents.schema';

/**
 * Sending state of a contract-type document, one row per document. Access
 * follows the document (its author); fields, the frozen copy, signatures and
 * events live in `data` and are always read and written whole, under a lock.
 */
export const contracts = pgTable(
  'contracts',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .unique()
      .references(() => documents.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('draft'),
    publicToken: text('public_token').unique(),
    version: integer('version').notNull().default(0),
    data: jsonb('data').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [index('contracts_status_idx').on(t.status)]
);

export type ContractRow = typeof contracts.$inferSelect;
