/**
 * Daily exchange rates for converting dashboard totals into the owner's main
 * currency. Source: Frankfurter (European Central Bank reference rates, free,
 * no key). Only currency codes leave the server.
 */

const SOURCE = 'https://api.frankfurter.dev/v1/latest';
const TTL_MS = 12 * 60 * 60 * 1000;
const TIMEOUT_MS = 5000;

export interface Rates {
  base: string;
  /** Date the ECB published these rates (YYYY-MM-DD). */
  date: string;
  /** Units of each currency per 1 unit of `base`. Currencies the ECB does not cover are absent. */
  rates: Record<string, number>;
}

// shortcut: per-process cache; several API machines each fetch once per 12h, fine at this scale.
const cache = new Map<string, { at: number; value: Rates }>();

/** Null when the source is down or does not know `base`: the dashboard then keeps currencies apart. */
export async function getRates(base: string, fetcher: typeof fetch = fetch): Promise<Rates | null> {
  const hit = cache.get(base);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  try {
    const res = await fetcher(`${SOURCE}?base=${encodeURIComponent(base)}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return hit?.value ?? null;
    const body = (await res.json()) as { base?: string; date?: string; rates?: Record<string, number> };
    if (body.base !== base || !body.date || !body.rates) return hit?.value ?? null;
    const value: Rates = { base, date: body.date, rates: body.rates };
    cache.set(base, { at: Date.now(), value });
    return value;
  } catch {
    // Stale beats nothing: a rate from yesterday still makes a useful estimate.
    return hit?.value ?? null;
  }
}

export const clearRatesCache = () => cache.clear();
