import pricesData from '../../data/prices.json';
import type { Price, ProviderId, Usage } from './types';

const PRICES = pricesData.models as Record<string, Price>;
const PER = 1_000_000;

export function priceFor(provider: ProviderId, model: string, table: Record<string, Price> = PRICES): Price | null {
  return table[`${provider}:${model}`] ?? null;
}

export function totalTokens(u: Usage): number {
  return u.uncachedInput + u.cacheWrite + u.cacheRead + u.output;
}

/** What the call actually cost, from the provider's own usage numbers. Null when any needed price is missing. */
export function actualCost(u: Usage, p: Price | null): number | null {
  if (u.billed != null) return u.billed;
  const full = standardCost(u, p);
  return full == null ? null : full * (1 - tierShare(u));
}

/** Anthropic bills 1-hour cache writes at twice the normal input rate. */
export const CACHE_1H_MULTIPLIER = 2;

const tierShare = (u: Usage) => u.billed == null && u.tierDiscount && u.tierDiscount > 0 && u.tierDiscount < 1 ? u.tierDiscount : 0;

/** The call at the standard tier: what it would have cost without flex or batch. */
export function standardCost(u: Usage, p: Price | null): number | null {
  if (!p || p.input == null || p.output == null) return null;
  const w1h = Math.min(u.cacheWrite, Math.max(0, u.cacheWrite1h ?? 0));
  const cw = u.cacheWrite ? p.cacheWrite ?? p.input : 0;
  const cr = u.cacheRead ? p.cacheRead : 0;
  if (u.cacheRead && cr == null) return null;
  const writes = (u.cacheWrite - w1h) * cw + w1h * p.input * CACHE_1H_MULTIPLIER;
  return (u.uncachedInput * p.input + writes + u.cacheRead * (cr ?? 0) + u.output * p.output) / PER;
}

/** What a cheaper service tier took off this call. Measured: the provider confirms the tier. */
export function tierSaving(u: Usage, p: Price | null): number | null {
  const full = standardCost(u, p);
  return full == null ? null : full * tierShare(u);
}

/**
 * The conservative "without Frugalkey" estimate:
 * every input token (cached or not) re-priced at the uncached rate, plus the
 * tokens trimming and splitting kept out of the request. Output is priced the
 * same in both, so no output savings are ever claimed.
 */
export function baselineCost(u: Usage, p: Price | null, avoidedInputTokens: number): number | null {
  if (!p || p.input == null || p.output == null) return null;
  // Keep the actual provider charge as the base. Do not claim a free
  // credit, a route discount or a different billing tier as a cache saving.
  if (u.billed != null) {
    if (!u.billed) return 0;
    const read = u.cacheRead * (p.input - (p.cacheRead ?? p.input));
    const write = u.cacheWrite * ((p.cacheWrite ?? p.input) - p.input);
    return u.billed + (read - write + Math.max(0, avoidedInputTokens) * p.input) / PER;
  }
  const input = u.uncachedInput + u.cacheWrite + u.cacheRead + Math.max(0, avoidedInputTokens);
  return (input * p.input + u.output * p.output) / PER;
}

export interface Ledger {
  actual: number;
  baseline: number;
  tokens: number;
  unpriced: number;
  /** Net caching saving from provider-reported cache tokens (0.4.0+). Can be negative while cache writes outweigh reads. */
  measured?: number;
  /** Tokens trimming and splitting kept out, priced at the input rate (0.4.0+). */
  estimated?: number;
}

export const emptyLedger = (): Ledger => ({ actual: 0, baseline: 0, tokens: 0, unpriced: 0, measured: 0, estimated: 0 });

/** Caching saving for one call: cache reads re-priced at the normal input rate, minus any extra cache-write cost. */
export function cacheSaving(u: Usage, p: Price | null): number | null {
  if (!p || p.input == null) return null;
  if (u.cacheRead && p.cacheRead == null) return null;
  const w1h = Math.min(u.cacheWrite, Math.max(0, u.cacheWrite1h ?? 0));
  const read = u.cacheRead * (p.input - (p.cacheRead ?? p.input));
  const write = (u.cacheWrite - w1h) * ((p.cacheWrite ?? p.input) - p.input) + w1h * p.input * (CACHE_1H_MULTIPLIER - 1);
  // Priced at standard rates, like the baseline; tierSaving covers the rest, so the two add up to baseline minus actual.
  return (read - write) / PER;
}

/** Input tokens kept out of a request, priced at the input rate. Always an estimate (about 4 characters a token). */
export function avoidedCost(avoidedInputTokens: number, p: Price | null): number | null {
  if (!p || p.input == null) return null;
  return (Math.max(0, avoidedInputTokens) * p.input) / PER;
}

/** Add one call to a running total. Calls without a verified price are counted but never priced. */
export function record(l: Ledger, u: Usage, p: Price | null, avoided: number): Ledger {
  const a = actualCost(u, p);
  const b = baselineCost(u, p, avoided);
  const tokens = l.tokens + totalTokens(u);
  if (a == null || b == null) return { ...l, tokens, unpriced: l.unpriced + 1 };
  // A provider that reports a zero charge (free credit or route) gets no saving at all, as in baselineCost.
  const free = u.billed === 0;
  return {
    actual: l.actual + a, baseline: l.baseline + b, tokens, unpriced: l.unpriced,
    measured: (l.measured ?? 0) + (free ? 0 : (cacheSaving(u, p) ?? 0) + (tierSaving(u, p) ?? 0)),
    estimated: (l.estimated ?? 0) + (free ? 0 : avoidedCost(avoided, p) ?? 0),
  };
}

export function saved(l: Ledger): { dollars: number; percent: number } {
  const dollars = Math.max(0, l.baseline - l.actual);
  return { dollars, percent: l.baseline > 0 ? Math.round((dollars / l.baseline) * 100) : 0 };
}

export interface SavedBreakdown {
  /** Net saved, never below zero. Equals measured + estimated. */
  total: number;
  percent: number;
  /** Caching saving, from provider-reported tokens. Never below zero. */
  measured: number;
  /** Trimming and splitting, plus any saving recorded before 0.4.0 split the figures. */
  estimated: number;
  /** How much more caching cost than it saved, when it did; 0 otherwise. */
  cacheOverspend: number;
}

/**
 * The meter's split. Upgrade and review messages quote only `measured` as fact;
 * `estimated` is always labeled "about". Savings recorded before 0.4.0 carry no
 * split, so they count as estimated rather than claimed as measured.
 */
export function savedBreakdown(l: Ledger): SavedBreakdown {
  const { dollars: total, percent } = saved(l);
  const m = l.measured ?? 0;
  const measured = Math.min(total, Math.max(0, m));
  return { total, percent, measured, estimated: Math.max(0, total - measured), cacheOverspend: Math.max(0, -m) };
}

export const PRICE_STALE_DAYS = 30;

/** The price file's check date for a model, and whether it is old enough to show in amber. */
export function priceCheck(provider: ProviderId, model: string, now = Date.now(), table: Record<string, Price> = PRICES):
  { checked: string; ageDays: number; stale: boolean } | null {
  const p = priceFor(provider, model, table);
  if (!p?.verified || !p.checked) return null;
  const at = Date.parse(`${p.checked}T00:00:00Z`);
  if (!Number.isFinite(at)) return null;
  const ageDays = Math.max(0, Math.floor((now - at) / 86_400_000));
  return { checked: p.checked, ageDays, stale: ageDays > PRICE_STALE_DAYS };
}

// ---------- This week (0.5.0, for the shareable savings card) ----------

export interface WeekLedger { week: string; ledger: Ledger }

/** Local date (YYYY-MM-DD) of the Monday that starts this week. */
export function weekKey(now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function thisWeek(w: WeekLedger | null, now = new Date()): WeekLedger {
  const week = weekKey(now);
  return w && w.week === week ? w : { week, ledger: emptyLedger() };
}

export function recordWeek(w: WeekLedger | null, u: Usage, p: Price | null, avoided: number, now = new Date()): WeekLedger {
  const cur = thisWeek(w, now);
  return { week: cur.week, ledger: record(cur.ledger, u, p, avoided) };
}
