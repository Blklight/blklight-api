import { describe, expect, it } from 'vitest';
import { maskDocument, newSealCode, sealPublicKeys, sealRecord, verifySeal } from '../../src/features/contracts/contracts.seal';

describe('contract seal', () => {
  it('verifies its own record and nothing else', () => {
    const record = { code: 'BLK-TEST', signers: [{ name: 'Maria', at: '2026-12-09' }] };
    const sealed = sealRecord(record)!;
    expect(sealed).not.toBeNull();
    expect(verifySeal(record, sealed.keyId, sealed.signature)).toBe(true);
    // Key order does not matter (canonical JSON); content does.
    expect(verifySeal({ signers: record.signers, code: 'BLK-TEST' }, sealed.keyId, sealed.signature)).toBe(true);
    expect(verifySeal({ ...record, code: 'BLK-OTHER' }, sealed.keyId, sealed.signature)).toBe(false);
    expect(verifySeal(record, 'unknown', sealed.signature)).toBe(false);
    expect(verifySeal(record, sealed.keyId, 'garbage')).toBe(false);
  });

  it('publishes the current key', () => {
    const keys = sealPublicKeys();
    expect(keys.filter((k) => k.current)).toHaveLength(1);
    expect(keys[0]).toMatchObject({ algorithm: 'Ed25519' });
  });

  it('makes readable codes and masks documents to the last 4 characters', () => {
    expect(newSealCode()).toMatch(/^BLK-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(maskDocument('529.982.247-25')).toBe('•••.•••.•47-25');
    expect(maskDocument('AB 123456')).toBe('•• ••3456');
  });
});
