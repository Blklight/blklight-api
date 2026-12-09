import { describe, expect, it } from 'vitest';
import {
  formatDocument,
  formatTaxId,
  guessIdType,
  normalizeTaxId,
  partyIdType,
  taxIdKind,
  validDocument,
} from '../../src/features/contracts/contracts.tax-id';
import { canonicalJson, contractHash, EMPTY_FIELDS } from '../../src/features/contracts/contracts.rules';

describe('taxIdKind', () => {
  it('accepts valid CPF and CNPJ, numeric or alphanumeric', () => {
    expect(taxIdKind('529.982.247-25')).toBe('cpf');
    expect(taxIdKind('11.222.333/0001-81')).toBe('cnpj');
    expect(taxIdKind('12.ABC.345/01DE-35')).toBe('cnpj');
    expect(taxIdKind('12abc34501de35')).toBe('cnpj');
  });

  it('rejects wrong check digits, repeated digits and other lengths', () => {
    expect(taxIdKind('529.982.247-24')).toBeNull();
    expect(taxIdKind('111.111.111-11')).toBeNull();
    expect(taxIdKind('11.222.333/0001-80')).toBeNull();
    expect(taxIdKind('12.ABC.345/01DE-36')).toBeNull();
    expect(taxIdKind('123')).toBeNull();
    expect(taxIdKind('')).toBeNull();
  });

  it('normalizes and formats', () => {
    expect(normalizeTaxId('529.982.247-25')).toBe('52998224725');
    expect(formatTaxId('52998224725')).toBe('529.982.247-25');
    expect(formatTaxId('12ABC34501DE35')).toBe('12.ABC.345/01DE-35');
    expect(formatTaxId('P123')).toBe('P123');
  });
});

describe('contractHash', () => {
  it('ignores key order and changes with content', () => {
    expect(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] })).toBe('{"a":[{"x":1,"y":2}],"b":1}');
    const a = contractHash('T', { type: 'doc', content: [] }, EMPTY_FIELDS);
    const b = contractHash('T', { content: [], type: 'doc' }, { ...EMPTY_FIELDS });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(contractHash('T2', { type: 'doc', content: [] }, EMPTY_FIELDS)).not.toBe(a);
  });
});

describe('document types', () => {
  it('checks digits only for CPF and CNPJ', () => {
    expect(validDocument('529.982.247-25', 'cpf')).toBe(true);
    expect(validDocument('529.982.247-24', 'cpf')).toBe(false);
    expect(validDocument('11.222.333/0001-81', 'cpf')).toBe(false);
    expect(validDocument('MG-12.345.678', 'rg')).toBe(true);
    expect(validDocument('X1', 'passport')).toBe(false);
  });

  it('guesses the type of a number saved without one', () => {
    expect(guessIdType('529.982.247-25')).toBe('cpf');
    expect(guessIdType('11.222.333/0001-81')).toBe('cnpj');
    expect(guessIdType('AB123456')).toBe('other');
    expect(guessIdType('')).toBe('cpf');
    expect(partyIdType({ taxId: '529.982.247-25', idType: 'rg' })).toBe('rg');
  });

  it('formats CPF and CNPJ, keeps other documents as typed', () => {
    expect(formatDocument('52998224725', 'cpf')).toBe('529.982.247-25');
    expect(formatDocument(' AB 123456 ', 'passport')).toBe('AB 123456');
  });
});
