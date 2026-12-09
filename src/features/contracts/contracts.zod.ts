import { z } from 'zod';
import { ID_TYPES, validDocument } from './contracts.tax-id';
import { PARTY_ROLES } from './contracts.types';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date');
const text = (max: number) => z.string().trim().max(max);
const currency = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Invalid currency')
  .refine((code) => Intl.supportedValuesOf('currency').includes(code), 'Unsupported currency');

export const partySchema = z
  .object({
    role: z.enum(PARTY_ROLES),
    name: z.string().trim().min(1).max(200),
    taxId: text(32),
    idType: z.enum(ID_TYPES).optional(),
    id: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
    username: z
      .string()
      .trim()
      .transform((v) => v.replace(/^@/, '').toLowerCase())
      .pipe(z.string().max(40))
      .optional(),
    email: z.union([z.literal(''), z.email()]),
    emailCode: z.boolean().optional(),
    address: text(500),
  })
  .refine((p) => !p.emailCode || !!p.email, {
    path: ['emailCode'],
    message: 'A code by email needs the party\'s email',
  })
  .refine((p) => !p.taxId || !p.idType || validDocument(p.taxId, p.idType), {
    path: ['taxId'],
    message: 'Invalid document for its type',
  });

export const contractFieldsSchema = z
  .object({
    parties: z.array(partySchema).max(10),
    amountCents: z.number().int().min(0).max(1_000_000_000_00).nullable(),
    currency,
    paymentTerms: text(2000),
    startsAt: isoDate.nullable(),
    endsAt: isoDate.nullable(),
    signBy: isoDate.nullable(),
  })
  .refine((f) => {
    const ids = f.parties.flatMap((p) => (p.id ? [p.id] : []));
    return new Set(ids).size === ids.length;
  }, { path: ['parties'], message: 'Party ids must be unique' })
  .refine((f) => !f.startsAt || !f.endsAt || f.startsAt <= f.endsAt, {
    path: ['endsAt'],
    message: 'End date must not be before the start date',
  });

export const linkActionSchema = z.object({ action: z.enum(['revoke', 'regenerate']) });

const copyHash = z.string().regex(/^[a-f0-9]{64}$/, 'Invalid hash');

/** `hash` is the copy the client read: a resend in between must not be signed blindly. */
export const signSchema = z.object({
  hash: copyHash,
  name: z.string().trim().min(3).max(200),
  taxId: z.string().trim().min(3).max(32),
  accept: z.literal(true),
  /** Required when the party signs with a code sent by email. */
  code: z.string().trim().regex(/^\d{6}$/).optional(),
});

export const codeRequestSchema = z.object({ hash: copyHash });

export const declineSchema = z.object({ hash: copyHash, reason: text(1000) });

export type ContractFieldsBody = z.infer<typeof contractFieldsSchema>;
export type SignBody = z.infer<typeof signSchema>;
export type DeclineBody = z.infer<typeof declineSchema>;
export type CodeRequestBody = z.infer<typeof codeRequestSchema>;
