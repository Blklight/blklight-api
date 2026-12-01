import { z } from 'zod';
import { COMPLEXITY, DISCOUNT_TYPES, TAX_MODES } from './invoices.calc';
import { PAPER_TEXTURES, PAYMENT_METHODS } from './invoices.types';

/** "me" or "org:<id>"; resolved against the caller's memberships in the service. */
export const ownerKeySchema = z
  .string()
  .regex(/^(me|org:[A-Za-z0-9_-]{1,64})$/, 'Invalid owner');

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date');
const money = z.number().int().min(0).max(1_000_000_000_00);
const text = (max: number) => z.string().trim().max(max);
const currency = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Invalid currency')
  .refine((code) => Intl.supportedValuesOf('currency').includes(code), 'Unsupported currency');

export const invoiceItemSchema = z
  .object({
    id: z.string().min(1).max(64),
    type: z.enum(['hourly', 'fixed']),
    name: z.string().trim().min(1).max(200),
    hours: z.number().min(0).max(100_000),
    complexity: z.enum(COMPLEXITY),
    quantity: z.number().min(0).max(1_000_000),
    unitPriceCents: money.positive(),
  })
  .refine((i) => (i.type === 'hourly' ? i.hours > 0 : i.quantity > 0), 'Hours or quantity must be positive');

export const invoiceDraftSchema = z
  .object({
    clientId: z.string().nullable(),
    projectName: z.string().trim().min(1).max(120),
    description: text(5000),
    contingencyPct: z.number().min(0).max(100),
    discountType: z.enum(DISCOUNT_TYPES),
    discountValue: z.number().min(0),
    taxLabel: text(40),
    taxPct: z.number().min(0).max(100),
    taxMode: z.enum(TAX_MODES),
    hoursPerDay: z.number().int().min(1).max(24),
    currency,
    issueDate: isoDate,
    dueDate: isoDate.nullable(),
    validUntil: isoDate.nullable(),
    terms: text(5000),
    notes: text(5000),
    items: z.array(invoiceItemSchema).max(200),
    contractDocumentId: z.string().nullable(),
    contractTitle: text(300).nullable(),
  })
  .refine((d) => d.discountType !== 'percent' || d.discountValue <= 100, {
    path: ['discountValue'],
    message: 'Percent discount must be at most 100',
  });

export const createInvoiceSchema = z.object({
  owner: ownerKeySchema,
  kind: z.enum(['quote', 'invoice']),
  projectName: text(120).default(''),
});

export const listInvoicesQuerySchema = z.object({
  owner: ownerKeySchema,
  filter: z.enum(['all', 'quotes', 'invoices', 'pending', 'overdue']).default('all'),
});

export const ownerQuerySchema = z.object({ owner: ownerKeySchema });
export const ratesQuerySchema = z.object({ base: currency });

export const clientSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.union([z.literal(''), z.email()]),
  taxId: text(32),
  address: text(500),
  notes: text(2000),
});

export const brandSchema = z.object({
  logoUrl: z.url().max(2048).nullable(),
  businessName: text(120),
  taxId: text(32),
  email: z.union([z.literal(''), z.email()]),
  phone: text(40),
  address: text(500),
  paymentInstructions: text(2000),
  pixKey: text(77),
  pixCity: text(15),
  defaultTerms: text(5000),
  footerNote: text(1000),
  defaultHourlyRateCents: money.positive(),
  currency,
  paperTexture: z.enum(PAPER_TEXTURES),
  // Optional so older clients keep saving; absent means hidden.
  showComplexity: z.boolean().default(false),
  showContingency: z.boolean().default(false),
});

export const paymentSchema = z.object({
  date: isoDate,
  amountCents: money.positive(),
  method: z.enum(PAYMENT_METHODS),
  note: text(200),
});

export const statusSchema = z.object({ status: z.enum(['paid', 'void']) });
export const linkActionSchema = z.object({ action: z.enum(['revoke', 'regenerate']) });

export const decisionSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('approve'),
    name: z.string().trim().min(1).max(120),
    acceptContract: z.boolean(),
  }),
  z.object({ decision: z.literal('reject'), reason: text(1000) }),
]);

export type InvoiceDraftBody = z.infer<typeof invoiceDraftSchema>;
export type ClientBody = z.infer<typeof clientSchema>;
export type BrandBody = z.infer<typeof brandSchema>;
export type PaymentBody = z.infer<typeof paymentSchema>;
export type DecisionBody = z.infer<typeof decisionSchema>;
