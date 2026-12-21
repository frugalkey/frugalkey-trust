import { describe, expect, it } from 'vitest';
import { cacheSaving, emptyLedger, priceCheck, record, saved, savedBreakdown, type Ledger } from '../src/core/savings';
import { addMissed, capProgress, missedThisMonth, nudgeAllowed, PERSONAL_MONTHLY, trialSummary, trialSummaryDay, emptyNudges } from '../src/core/conversion';
import { planFor, TRIAL_DAYS, type Plan } from '../src/core/plan';
import { afterReport, count, dueReport, emptyUsage, onSend, onShown, onUpgradeClick, onUpgraded, REPORT_EVERY_MS, setOptIn, USAGE_ENDPOINT } from '../src/core/usage';
import { LESSONS_INSTRUCTION, skillRules, systemPrompt } from '../src/core/rules';
import type { Price, Usage } from '../src/core/types';

const DAY = 86_400_000;
const P: Price = { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20, verified: true };
const u = (x: Partial<Usage>): Usage => ({ uncachedInput: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...x });

describe('measured and estimated savings', () => {
  it('splits the saving into caching (measured) and trimming or splitting (estimated), summing to the total', () => {
    const l = record(emptyLedger(), u({ uncachedInput: 2000, cacheRead: 100_000, output: 500 }), P, 50_000);
    const b = savedBreakdown(l);
    expect(b.measured).toBeCloseTo(100_000 * 3.8 / 1e6);
    expect(b.estimated).toBeCloseTo(50_000 * 4 / 1e6);
    expect(b.measured + b.estimated).toBeCloseTo(saved(l).dollars);
    expect(b.total).toBeCloseTo(saved(l).dollars);
  });
  it('matches the baseline for a provider-reported charge', () => {
    const l = record(emptyLedger(), u({ billed: 0.05, uncachedInput: 1000, cacheRead: 20_000 }), P, 10_000);
    const b = savedBreakdown(l);
    expect(b.measured + b.estimated).toBeCloseTo(l.baseline - l.actual);
  });
  it('claims nothing for a zero charge', () => {
    const l = record(emptyLedger(), u({ billed: 0, cacheRead: 20_000 }), P, 10_000);
    expect(savedBreakdown(l)).toMatchObject({ total: 0, measured: 0, estimated: 0 });
  });
  it('never shows caching below zero and reports how much more it cost', () => {
    const l = record(emptyLedger(), u({ cacheWrite: 100_000 }), P, 1_000_000);
    const b = savedBreakdown(l);
    expect(b.measured).toBe(0);
    expect(b.cacheOverspend).toBeCloseTo(0.1);
    expect(b.estimated).toBeCloseTo(b.total);
  });
  it('treats a 0.3.0 ledger with no split as estimated, never measured', () => {
    const old: Ledger = { actual: 1, baseline: 3, tokens: 10, unpriced: 0 };
    expect(savedBreakdown(old)).toMatchObject({ total: 2, measured: 0, estimated: 2 });
    const next = record(old, u({ uncachedInput: 1000, cacheRead: 10_000 }), P, 0);
    expect(savedBreakdown(next).measured).toBeCloseTo(cacheSaving(u({ cacheRead: 10_000 }), P)!);
  });
  it('keeps the measured figure within the total when estimates were negative-free but caching dominated', () => {
    const b = savedBreakdown({ actual: 1, baseline: 1.5, tokens: 0, unpriced: 0, measured: 0.9, estimated: 0 });
    expect(b.measured).toBe(0.5);
    expect(b.estimated).toBe(0);
  });
});

describe('price check date', () => {
  const table = { 'anthropic:m': { ...P, checked: '2026-12-13' }, 'anthropic:u': { ...P, verified: false, checked: '2026-12-13' } };
  it('is fresh for 30 days and amber after', () => {
    expect(priceCheck('anthropic', 'm', Date.UTC(2027, 0, 12), table)).toEqual({ checked: '2026-12-13', ageDays: 30, stale: false });
    expect(priceCheck('anthropic', 'm', Date.UTC(2027, 0, 13), table)?.stale).toBe(true);
  });
  it('has no date for unverified or unknown models', () => {
    expect(priceCheck('anthropic', 'u', Date.now(), table)).toBeNull();
    expect(priceCheck('anthropic', 'x', Date.now(), table)).toBeNull();
  });
  it('covers every verified launch price in the shipped file', () => {
    expect(priceCheck('anthropic', 'claude-opus-5-5', Date.UTC(2026, 11, 16))).toMatchObject({ checked: '2026-12-13', stale: false });
  });
});

describe('plan bar', () => {
  it('projects the cap date from this month\'s pace', () => {
    expect(capProgress(10, new Date(2026, 11, 11))).toEqual({ spent: 10, limit: 20, fraction: 0.5, reached: false, projectedDate: '2026-12-21' });
  });
  it('shows no date when the pace runs past month end, nothing spent, or already reached', () => {
    expect(capProgress(5, new Date(2026, 11, 11)).projectedDate).toBeNull();
    expect(capProgress(0, new Date(2026, 11, 11)).projectedDate).toBeNull();
    expect(capProgress(25, new Date(2026, 11, 11))).toMatchObject({ fraction: 1, reached: true, projectedDate: null });
  });
  it('treats the first hours of a month as a full day', () => {
    expect(capProgress(1, new Date(2026, 11, 1, 1)).projectedDate).toBe('2026-12-21');
  });
});

describe('missed savings', () => {
  it('adds within a month and resets at the next', () => {
    let m = addMissed(null, 1.5, new Date(2026, 11, 20));
    m = addMissed(m, 0.5, new Date(2026, 11, 21));
    expect(missedThisMonth(m, new Date(2026, 11, 31))).toBe(2);
    expect(missedThisMonth(m, new Date(2027, 0, 1))).toBe(0);
    expect(addMissed(m, 1, new Date(2027, 0, 2)).dollars).toBe(1);
  });
});

describe('trial summary', () => {
  const start = Date.UTC(2026, 11, 1);
  const trial = (day: number): Plan => planFor({ paid: false, startedAt: start, monthSpent: 0, now: start + (day - 1) * DAY + 1000 });
  it('is due on day 10, then on day 13, once each', () => {
    expect(trialSummaryDay(trial(9), [])).toBeNull();
    expect(trialSummaryDay(trial(10), [])).toBe(10);
    expect(trialSummaryDay(trial(11), [10])).toBeNull();
    expect(trialSummaryDay(trial(13), [10])).toBe(13);
    expect(trialSummaryDay(trial(14), [10, 13])).toBeNull();
  });
  it('shows only the day 13 card to someone who first opens then', () => {
    expect(trialSummaryDay(trial(13), [])).toBe(13);
    expect(trialSummaryDay(trial(13), [13])).toBeNull();
  });
  it('is never shown outside the trial', () => {
    expect(trialSummaryDay(planFor({ paid: false, startedAt: start, monthSpent: 0, now: start + TRIAL_DAYS * DAY }), [])).toBeNull();
    expect(trialSummaryDay(planFor({ paid: true, startedAt: start, monthSpent: 0, now: start + 9 * DAY }), [])).toBeNull();
  });
  it('offers Personal only when it would add at least its price over Free', () => {
    const heavy = trialSummary(10, { total: 6, percent: 20, measured: 1, estimated: 5, cacheOverspend: 0 }, 20, start, start + 10 * DAY);
    expect(heavy.monthlySpend).toBeCloseTo(60.88, 1);
    expect(heavy.personalAdds).toBeGreaterThanOrEqual(PERSONAL_MONTHLY);
    expect(heavy.offer).toBe(true);
  });
  it('says Free is enough when spend stays under the cap, however large the percentage saved', () => {
    const light = trialSummary(10, { total: 6, percent: 60, measured: 1, estimated: 5, cacheOverspend: 0 }, 4, start, start + 10 * DAY);
    expect(light.personalAdds).toBe(0);
    expect(light.offer).toBe(false);
  });
  it('does not count caching toward the offer, since Free keeps it on', () => {
    const cacheOnly = trialSummary(10, { total: 30, percent: 50, measured: 30, estimated: 0, cacheOverspend: 0 }, 30, start, start + 10 * DAY);
    expect(cacheOnly.offer).toBe(false);
  });
});

describe('upgrade-message rules', () => {
  const free = planFor({ paid: false, startedAt: 0, monthSpent: 0, now: 30 * DAY });
  const now = new Date(2026, 11, 16, 15).getTime();
  const ctx = { streaming: false, trialEndScreen: false };
  it('never shows to paid users, while streaming, or on the trial-end screen', () => {
    expect(nudgeAllowed(free, emptyNudges(), ctx, now)).toBe(true);
    expect(nudgeAllowed({ ...free, tier: 'paid' }, emptyNudges(), ctx, now)).toBe(false);
    expect(nudgeAllowed(free, emptyNudges(), { ...ctx, streaming: true }, now)).toBe(false);
    expect(nudgeAllowed(free, emptyNudges(), { ...ctx, trialEndScreen: true }, now)).toBe(false);
  });
  it('shows at most one a day', () => {
    const n = { ...emptyNudges(), lastShownAt: new Date(2026, 11, 16, 9).getTime() };
    expect(nudgeAllowed(free, n, ctx, now)).toBe(false);
    expect(nudgeAllowed(free, n, ctx, new Date(2026, 11, 17, 8).getTime())).toBe(true);
  });
  it('holds a dismissal for 7 days', () => {
    const n = { ...emptyNudges(), dismissedAt: now };
    expect(nudgeAllowed(free, n, ctx, now + 6.9 * DAY)).toBe(false);
    expect(nudgeAllowed(free, n, ctx, now + 7 * DAY)).toBe(true);
  });
  it('stays quiet when the clock is set back', () => {
    expect(nudgeAllowed(free, { ...emptyNudges(), lastShownAt: now }, ctx, now - 3 * DAY)).toBe(false);
    expect(nudgeAllowed(free, { ...emptyNudges(), dismissedAt: now }, ctx, now - 30 * DAY)).toBe(false);
  });
});

describe('opt-in usage totals', () => {
  const meta = { version: '0.4.0', browser: 'chrome' as const, tier: 'free' as const };
  it('counts nothing and sends nothing unless opted in', () => {
    const u0 = count(emptyUsage(), onSend('anthropic', 1, 1), 0);
    expect(u0).toEqual(emptyUsage());
    expect(dueReport(u0, meta, REPORT_EVERY_MS * 2, 'https://example.test')).toBeNull();
  });
  it('sends nothing while no endpoint is set', () => {
    const u1 = count(emptyUsage(true), onSend('anthropic', 1, 1), 0);
    expect(dueReport(u1, meta, REPORT_EVERY_MS * 2, null)).toBeNull();
  });
  it('sends nothing until the collector ships, then reports to it', () => {
    expect(USAGE_ENDPOINT).toBeNull();
    const u1 = count(emptyUsage(true), onSend('anthropic', 1, 1), 0);
    expect(dueReport(u1, meta, REPORT_EVERY_MS * 2)).toBeNull();
    expect(dueReport(u1, meta, REPORT_EVERY_MS * 2, 'https://frugalkey.com/api/usage')).not.toBeNull();
    expect(dueReport(emptyUsage(false), meta, REPORT_EVERY_MS * 2, 'https://frugalkey.com/api/usage')).toBeNull();
  });
  it('reports counts and rounded dollars once a week, with no identifiers', () => {
    let t = count(emptyUsage(true), onSend('anthropic', 0.123, 0.456), 0);
    t = count(t, onShown('plan-bar'), 1);
    expect(dueReport(t, meta, REPORT_EVERY_MS - 1, 'https://example.test')).toBeNull();
    const r = dueReport(t, meta, REPORT_EVERY_MS, 'https://example.test')!;
    expect(r).toMatchObject({ v: 1, sends: 1, providers: { anthropic: 1 }, measuredSaved: 0.1, estimatedSaved: 0.5, shown: { 'plan-bar': 1 }, days: 7 });
    expect(Object.keys(r).sort()).toEqual(['browser', 'clicked', 'days', 'estimatedSaved', 'interviews', 'measuredSaved', 'providers', 'sends', 'shown', 'splits', 'startOvers', 'tier', 'upgrades', 'v', 'version']);
    expect(afterReport(t)).toMatchObject({ optIn: true, sends: 0, since: null });
  });
  it('credits an upgrade to the surface that led to it', () => {
    let t = onUpgradeClick(emptyUsage(true), 'trial-summary');
    expect(t.clicked).toEqual({ 'trial-summary': 1 });
    t = onUpgraded(t);
    expect(t).toMatchObject({ upgrades: { 'trial-summary': 1 }, pendingSource: null });
    expect(onUpgraded(onUpgradeClick(emptyUsage(true), 'bogus')).upgrades).toEqual({ unknown: 1 });
  });
  it('drops everything counted when turned off', () => {
    const t = count(emptyUsage(true), onSend('openai', 1, 1), 0);
    expect(setOptIn(t, false)).toEqual(emptyUsage(false));
  });
});

describe('workflow skills', () => {
  it('adds Interview me after the pack rules so the cached prefix is unchanged', () => {
    const plain = systemPrompt('coding');
    const interview = systemPrompt('coding', skillRules('interview'));
    expect(interview.startsWith(plain)).toBe(true);
    expect(interview).toContain('Interview mode');
    expect(skillRules(null)).toEqual([]);
  });
  it('asks the restart brief for lessons, not just a summary', () => {
    expect(LESSONS_INSTRUCTION).toMatch(/did not work/);
  });
});
