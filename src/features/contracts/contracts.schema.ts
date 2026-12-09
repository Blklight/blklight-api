import { boolean, customType, index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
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

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * PDFs of a frozen copy signed outside the platform (e.g. gov.br). Kept in the
 * database, not the public bucket: they carry the parties' CPF/CNPJ and are
 * served only to the document's author.
 */
export const contractFiles = pgTable(
  'contract_files',
  {
    id: text('id').primaryKey(),
    contractId: text('contract_id')
      .notNull()
      .references(() => contracts.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    fileName: text('file_name').notNull(),
    bytes: integer('bytes').notNull(),
    /** Has a /ByteRange signature dictionary; not a validation of the certificate. */
    digitallySigned: boolean('digitally_signed').notNull(),
    data: bytea('data').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('contract_files_contract_idx').on(t.contractId)]
);
