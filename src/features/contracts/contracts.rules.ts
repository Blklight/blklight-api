import { createHash } from 'node:crypto';
import type { ContractData, ContractFields } from './contracts.types';

export const EMPTY_FIELDS: ContractFields = {
  parties: [],
  amountCents: null,
  currency: 'BRL',
  paymentTerms: '',
  startsAt: null,
  endsAt: null,
  signBy: null,
};

export const emptyData = (): ContractData => ({
  fields: EMPTY_FIELDS,
  snapshot: null,
  signatures: [],
  external: [],
  declineReason: null,
  viewedAt: null,
  events: [],
});

/** JSON with object keys sorted at every level, so equal content always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const contractHash = (title: string, content: unknown, fields: ContractFields) =>
  createHash('sha256').update(canonicalJson({ title, content, fields })).digest('hex');

export const today = () => new Date().toISOString().slice(0, 10);

export const isExpired = (status: string, fields: ContractFields) =>
  status === 'sent' && fields.signBy !== null && fields.signBy < today();
