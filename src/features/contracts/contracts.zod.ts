import { z } from 'zod';
import { taxIdKind } from './contracts.tax-id';
import { PARTY_ROLES } from './contracts.types';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date');
const text = (max: number) => z.string().trim().max(max);
const currency = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Invalid currency')
  .refine((code) => Intl.supportedValuesOf('currency').includes(code), 'Unsupported currency');

export const partySchema = z.object({
  role: z.enum(PARTY_ROLES),
  name: z.string().trim().min(1).max(200),
  // Free text: foreign parties have other documents; only the signer's is checked.
  taxId: text(32),
  email: z.union([z.literal(''), z.email()]),
  address: text(500),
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
  taxId: z.string().trim().max(32).refine((v) => taxIdKind(v) !== null, 'Invalid CPF or CNPJ'),
  accept: z.literal(true),
});

export const declineSchema = z.object({ hash: copyHash, reason: text(1000) });

export type ContractFieldsBody = z.infer<typeof contractFieldsSchema>;
export type SignBody = z.infer<typeof signSchema>;
export type DeclineBody = z.infer<typeof declineSchema>;
