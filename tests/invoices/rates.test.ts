import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRatesCache, getRates } from '../../src/features/invoices/invoices.rates';

const reply = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }) as Response);

beforeEach(() => clearRatesCache());

describe('getRates', () => {
  it('returns and caches the ECB rates', async () => {
    const fetcher = reply({ base: 'BRL', date: '2026-11-27', rates: { USD: 0.19 } });
    expect(await getRates('BRL', fetcher)).toEqual({ base: 'BRL', date: '2026-11-27', rates: { USD: 0.19 } });
    await getRates('BRL', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('answers null when the source fails or does not know the base', async () => {
    expect(await getRates('BRL', vi.fn(async () => { throw new Error('down'); }))).toBeNull();
    expect(await getRates('ARS', reply({ message: 'not found' }, false))).toBeNull();
  });
});
