import { describe, expect, it } from 'vitest';
import { actualCost, cacheSaving, record, emptyLedger, savedBreakdown, standardCost, tierSaving, baselineCost } from '../src/core/savings';
import { batchOutcome, cacheView, CACHE_TTL_MS } from '../src/core/tiers';
import { anthropic } from '../src/adapters/anthropic';
import { openai } from '../src/adapters/openai';
import { google } from '../src/adapters/google';
import { openrouter } from '../src/adapters/optional';
import type { Price, Usage } from '../src/core/types';

const p: Price = { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25, verified: true };
const u = (over: Partial<Usage> = {}): Usage => ({ uncachedInput: 1000, cacheWrite: 0, cacheRead: 10000, output: 500, ...over });
const opts = { model: 'm', system: 'sys', messages: [{ role: 'user' as const, text: 'hi' }], maxOutputTokens: 100 };

describe('0.6.0 cost accounting', () => {
  it('charges half on a cheaper tier and counts the difference as a measured saving', () => {
    const full = standardCost(u(), p)!;
    expect(actualCost(u({ tierDiscount: 0.5 }), p)).toBeCloseTo(full / 2, 10);
    expect(tierSaving(u({ tierDiscount: 0.5 }), p)).toBeCloseTo(full / 2, 10);
    expect(tierSaving(u(), p)).toBe(0);
  });
  it('keeps measured plus estimated equal to baseline minus actual', () => {
    const usage = u({ tierDiscount: 0.5, cacheWrite: 3000, cacheWrite1h: 1000 });
    const l = record(emptyLedger(), usage, p, 2000);
    const b = savedBreakdown(l);
    expect(b.measured + b.estimated).toBeCloseTo(l.baseline - l.actual, 10);
    expect(l.baseline).toBeCloseTo(baselineCost(usage, p, 2000)!, 10);
  });
  it('prices 1-hour cache writes at twice the input rate', () => {
    const fiveMin = standardCost(u({ cacheWrite: 1000 }), p)!;
    const oneHour = standardCost(u({ cacheWrite: 1000, cacheWrite1h: 1000 }), p)!;
    expect(oneHour - fiveMin).toBeCloseTo(1000 * (10 - 6.25) / 1e6, 10);
    expect(cacheSaving(u({ cacheWrite: 1000, cacheWrite1h: 1000, cacheRead: 0 }), p)).toBeCloseTo(-1000 * 5 / 1e6, 10);
  });
  it('never claims a tier discount on a provider-reported charge', () => {
    expect(actualCost(u({ billed: 0.01, tierDiscount: 0.5 }), p)).toBe(0.01);
    expect(tierSaving(u({ billed: 0.01, tierDiscount: 0.5 }), p)).toBe(0);
  });
});

describe('0.6.0 cache view', () => {
  const mark = { provider: 'anthropic' as const, model: 'm', at: 1000, ttl: '5m' as const, tokens: 50_000 };
  it('shows warm and cold costs for the active model', () => {
    const v = cacheView(mark, 'anthropic', 'm', p, false)!;
    expect(v.expiresAt).toBe(1000 + CACHE_TTL_MS['5m']);
    expect(v.warmCost).toBeCloseTo(50_000 * 0.5 / 1e6, 10);
    expect(v.coldCost).toBeCloseTo(50_000 * 6.25 / 1e6, 10);
    expect(cacheView(mark, 'anthropic', 'm', p, true)!.coldCost).toBeCloseTo(50_000 * 10 / 1e6, 10);
  });
  it('shows nothing for another model, a small cache or an unverified price', () => {
    expect(cacheView(mark, 'anthropic', 'other', p, false)).toBeNull();
    expect(cacheView({ ...mark, tokens: 500 }, 'anthropic', 'm', p, false)).toBeNull();
    expect(cacheView(mark, 'anthropic', 'm', { ...p, verified: false }, false)).toBeNull();
  });
});

describe('0.6.0 batch results', () => {
  const line = (id: string, result: object) => JSON.stringify({ custom_id: id, result });
  it('finds its own request among the lines', () => {
    const jsonl = [line('other', { type: 'errored' }), 'not json', line('fk-1', { type: 'succeeded', message: { content: [] } })].join('\n');
    expect(batchOutcome(jsonl, 'fk-1')).toEqual({ kind: 'succeeded', message: { content: [] } });
  });
  it('reports failures and missing rows', () => {
    expect(batchOutcome(line('fk-1', { type: 'expired' }), 'fk-1')).toEqual({ kind: 'failed', reason: 'expired' });
    expect(batchOutcome('', 'fk-1')).toEqual({ kind: 'failed', reason: 'missing' });
  });
});

describe('0.6.0 adapters', () => {
  it('asks OpenAI, OpenRouter and Gemini for the flex tier only when chosen', () => {
    for (const a of [openai, openrouter, google]) {
      expect(JSON.parse(a.chatRequest('k', opts).body!).service_tier).toBeUndefined();
      expect(JSON.parse(a.chatRequest('k', { ...opts, tier: 'flex' }).body!).service_tier).toBe('flex');
    }
    expect(JSON.parse(openai.chatRequest('k', { ...opts, model: 'gpt-6-astra', tier: 'flex' }).body!).service_tier).toBe('flex');
    expect(openai.parseChat({ choices: [{ message: { content: 'x' } }], service_tier: 'flex' }).servedTier).toBe('flex');
  });
  it('writes Claude\'s cache with the 1-hour lifetime when chosen, on both breakpoints', () => {
    const body = JSON.parse(anthropic.chatRequest('k', { ...opts, cacheTtl: '1h' }).body!);
    expect(body.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(body.messages.at(-1).content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(JSON.parse(anthropic.chatRequest('k', opts).body!).system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(anthropic.parseUsage({ input_tokens: 1, cache_creation_input_tokens: 40, cache_creation: { ephemeral_1h_input_tokens: 40 } }).cacheWrite1h).toBe(40);
  });
  it('counts tokens with model, system and messages only', () => {
    const r = anthropic.countRequest('k', { ...opts, effort: 'high' });
    expect(r.url).toBe('https://api.anthropic.com/v1/messages/count_tokens');
    expect(Object.keys(JSON.parse(r.body!)).sort()).toEqual(['messages', 'model', 'system']);
    expect(anthropic.parseCount({ input_tokens: 42 })).toBe(42);
    expect(anthropic.parseCount({})).toBeNull();
  });
  it('queues one request per batch with the same parameters as chat', () => {
    const r = anthropic.batchCreateRequest('k', opts, 'fk-1');
    const body = JSON.parse(r.body!);
    expect(r.url).toBe('https://api.anthropic.com/v1/messages/batches');
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0]).toEqual({ custom_id: 'fk-1', params: anthropic.params(opts) });
    expect(anthropic.batchCancelRequest('k', 'msgbatch_1').url).toBe('https://api.anthropic.com/v1/messages/batches/msgbatch_1/cancel');
    expect(anthropic.batchResultsRequest('k', 'msgbatch_1').url).toBe('https://api.anthropic.com/v1/messages/batches/msgbatch_1/results');
  });
});
