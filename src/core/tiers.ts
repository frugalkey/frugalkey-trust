/**
 * 0.6.0: cheaper ways to send the same request.
 * - Half price (flex tier) on OpenAI, Gemini and OpenRouter: same request, slower, 50% off.
 * - Send later on Claude: the Message Batches API, 50% off, reply usually within an hour.
 * - Cache timing on Claude: what the next message costs while the prompt cache is warm, and after it expires.
 */
import { CACHE_1H_MULTIPLIER } from './savings';
import type { Price, ProviderId } from './types';

export const HALF = 0.5;
/** Chrome stops an extension service worker that waits on one request for more than about 5 minutes. */
export const FLEX_TIMEOUT_MS = 270_000;
export const CACHE_TTL_MS = { '5m': 5 * 60_000, '1h': 60 * 60_000 } as const;
/** Below this many cached tokens the difference is a fraction of a cent: no banner. */
export const CACHE_BANNER_MIN_TOKENS = 4_000;

export interface CacheMark { provider: ProviderId; model: string; at: number; ttl: '5m' | '1h'; tokens: number }

export interface CacheView {
  expiresAt: number;
  tokens: number;
  ttl: '5m' | '1h';
  /** Re-reading the cached prefix on the next message, while warm. */
  warmCost: number;
  /** Writing it again after it expires, at the current cache setting. */
  coldCost: number;
}

/** Null when there is nothing worth showing: no cache, another model, too small, or no verified price. */
export function cacheView(m: CacheMark | null, active: ProviderId | null, model: string, p: Price | null, longCache: boolean): CacheView | null {
  if (!m || m.provider !== active || m.model !== model || m.tokens < CACHE_BANNER_MIN_TOKENS) return null;
  if (!p?.verified || p.input == null || p.cacheRead == null) return null;
  const write = longCache ? p.input * CACHE_1H_MULTIPLIER : p.cacheWrite ?? p.input;
  return { expiresAt: m.at + CACHE_TTL_MS[m.ttl], tokens: m.tokens, ttl: m.ttl,
    warmCost: (m.tokens * p.cacheRead) / 1e6, coldCost: (m.tokens * write) / 1e6 };
}

// ---------- Send later (Claude Message Batches) ----------

export interface PendingBatch {
  id: string;
  customId: string;
  provider: ProviderId;
  model: string;
  text: string;
  attachment?: string;
  /** Tokens trimming kept out when it was queued, for the savings estimate. */
  avoided: number;
  at: number;
}

export type BatchOutcome =
  | { kind: 'waiting' }
  | { kind: 'succeeded'; message: any }
  | { kind: 'failed'; reason: 'errored' | 'canceled' | 'expired' | 'missing' };

/** Read one request's outcome from a batch's JSONL results. Unknown or malformed lines are skipped. */
export function batchOutcome(jsonl: string, customId: string): BatchOutcome {
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.custom_id !== customId) continue;
    const t = row?.result?.type;
    if (t === 'succeeded' && row.result.message) return { kind: 'succeeded', message: row.result.message };
    if (t === 'errored' || t === 'canceled' || t === 'expired') return { kind: 'failed', reason: t };
  }
  return { kind: 'failed', reason: 'missing' };
}

export const newCustomId = (now = Date.now()) => `fk-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
