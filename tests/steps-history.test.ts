import { describe, expect, it } from 'vitest';
import { fitOutput, INPUT_MARGIN, MAX_STEPS, MIN_STEP_OUTPUT, nextStep, parsePlan, runSpent, stepMessage, validBudget, worstCase, type StepRun } from '../src/core/steps';
import { archive, MAX_ARCHIVE_CHARS, MAX_ARCHIVES, restorable, restore, type Archived } from '../src/core/history';
import { emptyLedger, recordWeek, savedBreakdown, thisWeek, weekKey } from '../src/core/savings';
import { founderOffer, formatPrice, isLifetime } from '../src/core/offers';
import type { Price } from '../src/core/types';

const P: Price = { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20, verified: true };

describe('step plan parsing', () => {
  it('reads strict JSON, fenced JSON and JSON inside prose', () => {
    const j = '{"steps":[{"title":"Outline","instruction":"List the sections"},{"title":"Draft","instruction":"Write it"}]}';
    expect(parsePlan(j)).toEqual([{ title: 'Outline', instruction: 'List the sections' }, { title: 'Draft', instruction: 'Write it' }]);
    expect(parsePlan('```json\n' + j + '\n```')).toHaveLength(2);
    expect(parsePlan('Here you go: ' + j + ' Hope that helps')).toHaveLength(2);
  });
  it('falls back to a numbered list and caps the number of steps', () => {
    const list = Array.from({ length: 9 }, (_, i) => `${i + 1}. Step ${i}: do thing ${i}`).join('\n');
    const steps = parsePlan(list)!;
    expect(steps).toHaveLength(MAX_STEPS);
    expect(steps[0]).toEqual({ title: 'Step 0', instruction: 'do thing 0' });
  });
  it('returns null when there is no plan', () => {
    expect(parsePlan('I need more details before I can plan this.')).toBeNull();
    expect(parsePlan('{"steps":[]}')).toBeNull();
  });
  it('fills a missing title or instruction from the other', () => {
    expect(parsePlan('{"steps":[{"instruction":"Only an instruction here"}]}')![0]!.title).toBe('Only an instruction here');
  });
  it('labels each step message with its position', () => {
    expect(stepMessage({ title: 'Draft', instruction: 'Write it' }, 1, 3)).toMatch(/^Step 2 of 3: Draft\nWrite it\n/);
  });
});

describe('budget per step', () => {
  it('cuts the output limit so the worst case fits the budget', () => {
    const limit = fitOutput(P, 1000, 0.05)!;
    expect(worstCase(P, 1000, limit)!).toBeLessThanOrEqual(0.05);
    expect(worstCase(P, 1000, limit + 1)!).toBeGreaterThan(0.05);
  });
  it('caps the output at the normal maximum and refuses when even a short reply will not fit', () => {
    expect(fitOutput(P, 100, 5)).toBe(4096);
    expect(fitOutput(P, 1000, (1000 * INPUT_MARGIN * 4 + (MIN_STEP_OUTPUT - 1) * 20) / 1e6)).toBeNull();
    expect(fitOutput(P, 1_000_000, 1)).toBeNull();
  });
  it('refuses unverified or unknown prices', () => {
    expect(fitOutput({ ...P, verified: false }, 10, 1)).toBeNull();
    expect(fitOutput(null, 10, 1)).toBeNull();
  });
  it('accepts budgets from $0.01 to $10 only', () => {
    expect([0.01, 0.25, 10].every(validBudget)).toBe(true);
    expect([0, 0.009, 10.01, NaN, '1' as any].some(validBudget)).toBe(false);
  });
  it('tracks the next step and total spend', () => {
    const r: StepRun = { goal: 'g', budget: 1, planCost: 0.01, stopped: null, steps: [
      { title: 'a', instruction: 'a', status: 'done', cost: 0.02 }, { title: 'b', instruction: 'b', status: 'pending', cost: null }] };
    expect(nextStep(r)).toBe(1);
    expect(runSpent(r)).toBeCloseTo(0.03);
    expect(nextStep(null)).toBe(-1);
  });
});

describe('full history archive', () => {
  const msg = (n: number, att = 0) => Array.from({ length: n }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', text: `m${i}`, ...(att ? { attachment: 'x'.repeat(att) } : {}) }));
  const a = (seed: string, n = 4, provider: 'anthropic' | 'openai' = 'anthropic'): Archived => ({ provider, seed, messages: msg(n), at: 1 });
  it('keeps the newest few', () => {
    let list: Archived[] = [];
    for (let i = 0; i < 5; i++) list = archive(list, a('s' + i));
    expect(list.map(x => x.seed)).toEqual(['s4', 's3', 's2'].slice(0, MAX_ARCHIVES));
  });
  it('drops attachments, then the oldest, to stay within the size limit', () => {
    const big: Archived = { provider: 'anthropic', seed: 'big', messages: msg(2, MAX_ARCHIVE_CHARS), at: 1 };
    const kept = archive([a('old')], big);
    expect(kept[0]!.seed).toBe('big');
    expect(kept[0]!.messages.every(m => !m.attachment)).toBe(true);
    const huge: Archived = { provider: 'anthropic', seed: 'huge', messages: [{ role: 'user', text: 'x'.repeat(MAX_ARCHIVE_CHARS - 2) }], at: 2 };
    expect(archive([a('old')], huge).map(x => x.seed)).toEqual(['huge']);
  });
  it('restores only for the same provider while the thread still starts from that brief', () => {
    const list = [a('brief A'), a('brief B', 4, 'openai')];
    const thread = [{ role: 'user' as const, text: 'brief A' }, { role: 'user' as const, text: 'new q' }, { role: 'assistant' as const, text: 'new a' }];
    expect(restorable(list, 'anthropic', thread)?.seed).toBe('brief A');
    expect(restorable(list, 'openai', thread)).toBeNull();
    expect(restorable(list, 'anthropic', [{ role: 'user', text: 'other' }])).toBeNull();
    expect(restore(list[0]!, thread).map(m => m.text)).toEqual(['m0', 'm1', 'm2', 'm3', 'new q', 'new a']);
  });
});

describe('this week', () => {
  it('starts weeks on Monday in local time', () => {
    expect(weekKey(new Date(2026, 11, 16))).toBe('2026-12-14');
    expect(weekKey(new Date(2026, 11, 20, 23))).toBe('2026-12-14');
    expect(weekKey(new Date(2026, 11, 21))).toBe('2026-12-21');
    expect(weekKey(new Date(2027, 0, 1))).toBe('2026-12-28');
  });
  it('resets on a new week', () => {
    const u = { uncachedInput: 1000, cacheWrite: 0, cacheRead: 100_000, output: 10 };
    const w = recordWeek(null, u, P, 0, new Date(2026, 11, 16));
    expect(savedBreakdown(w.ledger).measured).toBeGreaterThan(0);
    expect(thisWeek(w, new Date(2026, 11, 22)).ledger).toEqual(emptyLedger());
  });
});

describe('founder licence offer', () => {
  it('appears only while ExtensionPay lists the one-time founder plan', () => {
    const plans = [{ nickname: 'personal-monthly', interval: 'month', unitAmountCents: 600, currency: 'usd' },
      { nickname: 'founder-lifetime', interval: 'once', unitAmountCents: 9900, currency: 'usd' }];
    expect(founderOffer(plans)).toEqual({ cents: 9900, currency: 'USD' });
    expect(founderOffer(plans.slice(0, 1))).toBeNull();
    expect(founderOffer([{ ...plans[1], interval: 'year' }])).toBeNull();
    expect(founderOffer([{ ...plans[1], unitAmountCents: -1 }])).toBeNull();
    expect(founderOffer('bad')).toBeNull();
    expect(formatPrice({ cents: 9900, currency: 'USD' })).toBe('$99');
  });
  it('recognises a lifetime licence', () => {
    expect(isLifetime({ paid: true, plan: { nickname: 'founder-lifetime', interval: 'once' } })).toBe(true);
    expect(isLifetime({ paid: true, plan: { nickname: 'personal-yearly', interval: 'year' } })).toBe(false);
    expect(isLifetime({ paid: false, plan: { nickname: 'founder-lifetime' } })).toBe(false);
    expect(isLifetime({ paid: true, plan: null })).toBe(false);
  });
});
