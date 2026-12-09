// Shared with the front (src/features/contracts/tax-id.ts): keep both copies identical.

export type TaxIdKind = 'cpf' | 'cnpj';

/** Uppercase letters and digits only: "123.456.789-09" → "12345678909". */
export const normalizeTaxId = (raw: string) => raw.toUpperCase().replace(/[^0-9A-Z]/g, '');

// CNPJ characters count as their ASCII code minus 48, so digits keep their value (alphanumeric CNPJ, 2026).
const value = (c: string) => c.charCodeAt(0) - 48;

function checkDigit(body: string, weights: number[]) {
  const sum = weights.reduce((acc, w, i) => acc + value(body[i] as string) * w, 0);
  const r = sum % 11;
  return r < 2 ? 0 : 11 - r;
}

function validCpf(d: string) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const digit = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(d[i]) * (len + 1 - i);
    return ((sum * 10) % 11) % 10;
  };
  return digit(9) === Number(d[9]) && digit(10) === Number(d[10]);
}

const W1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const W2 = [6, ...W1];

function validCnpj(d: string) {
  if (!/^[0-9A-Z]{12}\d{2}$/.test(d) || /^(.)\1{13}$/.test(d)) return false;
  return checkDigit(d, W1) === Number(d[12]) && checkDigit(d, W2) === Number(d[13]);
}

/** CPF (11 digits) or CNPJ (14, numeric or alphanumeric); null when invalid. */
export function taxIdKind(raw: string): TaxIdKind | null {
  const d = normalizeTaxId(raw);
  if (d.length === 11) return validCpf(d) ? 'cpf' : null;
  if (d.length === 14) return validCnpj(d) ? 'cnpj' : null;
  return null;
}

/** "12345678909" → "123.456.789-09"; CNPJ → "12.ABC.345/01DE-35". Unknown input comes back as typed. */
export function formatTaxId(raw: string) {
  const d = normalizeTaxId(raw);
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  return raw;
}

/** The kinds of document a party can be identified by; only CPF and CNPJ have check digits. */
export const ID_TYPES = ['cpf', 'cnpj', 'rg', 'passport', 'other'] as const;
export type IdType = (typeof ID_TYPES)[number];

/** A type for a number saved without one (before types existed): CPF/CNPJ when valid, else "other" (CPF when empty). */
export const guessIdType = (raw: string): IdType => taxIdKind(raw) ?? (raw.trim() ? 'other' : 'cpf');

/** The party's document type, saved or guessed. */
export const partyIdType = (party: { idType?: IdType | null; taxId: string }): IdType =>
  party.idType ?? guessIdType(party.taxId);

/** CPF and CNPJ must pass their check digits; any other type needs at least 3 letters or digits. */
export function validDocument(raw: string, type: IdType) {
  if (type === 'cpf' || type === 'cnpj') return taxIdKind(raw) === type;
  return normalizeTaxId(raw).length >= 3;
}

/** CPF and CNPJ with their punctuation; any other document as typed. */
export const formatDocument = (raw: string, type: IdType) =>
  type === 'cpf' || type === 'cnpj' ? formatTaxId(raw) : raw.trim();
