import { boolean, customType, index, integer, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { documents } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';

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

/**
 * Who signs a contract on the platform: one row per party with a platform
 * signature area (or the client, when the text has none). Each gets its own
 * link; a party tied to a Blklight account must be signed by that account,
 * logged in. Signatures themselves live in the contract's `data`.
 */
export const contractSigners = pgTable(
  'contract_signers',
  {
    id: text('id').primaryKey(),
    contractId: text('contract_id')
      .notNull()
      .references(() => contracts.id, { onDelete: 'cascade' }),
    /** The party's stable id in the contract fields. */
    partyId: text('party_id').notNull(),
    profileId: text('profile_id').references(() => profiles.id, { onDelete: 'set null' }),
    token: text('token').unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [unique('contract_signers_party_uq').on(t.contractId, t.partyId), index('contract_signers_profile_idx').on(t.profileId)]
);

export type ContractSignerRow = typeof contractSigners.$inferSelect;

/**
 * Seals: a signed record of how a contract version was signed, verifiable by
 * anyone with its code against the platform's public key. Never changes.
 */
export const contractSeals = pgTable(
  'contract_seals',
  {
    code: text('code').primaryKey(),
    contractId: text('contract_id')
      .notNull()
      .references(() => contracts.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    record: jsonb('record').notNull(),
    /** Ed25519 over the canonical JSON of `record`, base64url. */
    signature: text('signature').notNull(),
    keyId: text('key_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => [index('contract_seals_contract_idx').on(t.contractId)]
);
