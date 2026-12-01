import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { profiles } from '../profiles/profiles.schema';
import { organizations } from '../organizations/organizations.schema';
import { documents } from '../documents/documents.schema';

/**
 * Every row belongs to exactly one owner: a profile (personal work) or an
 * organization (team work). The CHECK keeps the "exactly one" rule in SQL.
 */
const ownerColumns = {
  ownerProfileId: text('owner_profile_id').references(() => profiles.id, { onDelete: 'cascade' }),
  ownerOrgId: text('owner_org_id').references(() => organizations.id, { onDelete: 'cascade' }),
};

const exactlyOneOwner = (t: { ownerProfileId: unknown; ownerOrgId: unknown }) =>
  sql`num_nonnulls(${t.ownerProfileId}, ${t.ownerOrgId}) = 1`;

export const invoiceBrands = pgTable(
  'invoice_brands',
  {
    id: text('id').primaryKey(),
    ...ownerColumns,
    // BrandProfile (invoices.types.ts), validated by brandSchema on write.
    data: jsonb('data').notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    check('invoice_brands_one_owner', exactlyOneOwner(t)),
    uniqueIndex('invoice_brands_profile_uq').on(t.ownerProfileId).where(sql`${t.ownerProfileId} IS NOT NULL`),
    uniqueIndex('invoice_brands_org_uq').on(t.ownerOrgId).where(sql`${t.ownerOrgId} IS NOT NULL`),
  ]
);

export const invoiceClients = pgTable(
  'invoice_clients',
  {
    id: text('id').primaryKey(),
    ...ownerColumns,
    name: text('name').notNull(),
    email: text('email').notNull().default(''),
    taxId: text('tax_id').notNull().default(''),
    address: text('address').notNull().default(''),
    notes: text('notes').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    check('invoice_clients_one_owner', exactlyOneOwner(t)),
    index('invoice_clients_profile_idx').on(t.ownerProfileId),
    index('invoice_clients_org_idx').on(t.ownerOrgId),
  ]
);

/**
 * Indexed columns hold what queries filter on; the rest of the document
 * (items, adjustments, payments, events, snapshots) lives in `data` and is
 * always read and written whole, inside one transaction.
 */
export const invoices = pgTable(
  'invoices',
  {
    id: text('id').primaryKey(),
    ...ownerColumns,
    createdBy: text('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('draft'),
    number: integer('number').notNull(),
    clientId: text('client_id').references(() => invoiceClients.id, { onDelete: 'set null' }),
    contractDocumentId: text('contract_document_id').references(() => documents.id, { onDelete: 'set null' }),
    publicToken: text('public_token').unique(),
    data: jsonb('data').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    check('invoices_one_owner', exactlyOneOwner(t)),
    check('invoices_kind', sql`${t.kind} IN ('quote', 'invoice')`),
    uniqueIndex('invoices_profile_number_uq')
      .on(t.ownerProfileId, t.kind, t.number)
      .where(sql`${t.ownerProfileId} IS NOT NULL`),
    uniqueIndex('invoices_org_number_uq')
      .on(t.ownerOrgId, t.kind, t.number)
      .where(sql`${t.ownerOrgId} IS NOT NULL`),
    index('invoices_profile_idx').on(t.ownerProfileId, t.createdAt),
    index('invoices_org_idx').on(t.ownerOrgId, t.createdAt),
  ]
);

export type InvoiceRow = typeof invoices.$inferSelect;
export type InvoiceClientRow = typeof invoiceClients.$inferSelect;
