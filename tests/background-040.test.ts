import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { Request, Reply } from '../src/platform/messages';
const billing = vi.hoisted(() => ({startBackground() {}, getUser:vi.fn(), openPaymentPage:vi.fn(), openLoginPage:vi.fn()}));
vi.mock('extpay', () => ({ default: () => billing }));
vi.mock('../src/platform/vault', () => ({ open: async () => 'mock', wipeVault: async () => {}, seal: async () => 'sealed' }));

const day = 86_400_000;
const message = { type: 'send', provider: 'anthropic', text: 'draft' } as const;
const long = [{ role: 'user', text: 'x'.repeat(240004) }];
const model = 'claude-opus-5-5';
const request = vi.fn();
let fk: any;
let listener: (r: Request, sender: object, respond: (r: Reply) => void) => boolean;
type Fixture<T> = T extends {revision:number} ? Omit<T,'revision'> & {revision?:number} : T;
const run = (r: Fixture<Request>) => new Promise<Reply>(resolve => listener({revision:fk.revision ?? 0, ...r} as Request, {}, resolve));
const response = (cacheRead = 10000) => ({
  ok: true, json: async () => ({ model, content: [{ type: 'text', text: 'New brief' }],
    usage: { input_tokens: 2000, cache_read_input_tokens: cacheRead, output_tokens: 100 } }),
});
beforeEach(async () => {
  vi.resetModules();
  billing.getUser.mockReset().mockResolvedValue({paid:false});
  billing.openPaymentPage.mockReset();
  billing.openLoginPage.mockReset();
  request.mockReset().mockResolvedValue(response());
  vi.stubGlobal('fetch', request);
  fk = {
    firstRun: Date.now() - 4 * day, active: 'anthropic', sealed: { anthropic: 'sealed' },
    keys: [{ provider: 'anthropic', model, models: [model], masked: 'masked' }], pack: 'general',
    license: { paid: false, installedAt: null, checkedAt: Date.now() },
  };
  vi.stubGlobal('chrome', {
    runtime: { id: 'liedjfldgldecblejjbeidieolfljkhb', onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
    storage: { local: {
      get: async () => ({ fk: structuredClone(fk) }),
      set: async (data: any) => { fk = structuredClone(data.fk); },
      remove: async () => { fk = undefined; },
    } },
  });
  await import('../src/background');
});
afterEach(() => { vi.unstubAllGlobals(); });


const monthNow = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; };
const dayNow = () => { const d = new Date(); return `${monthNow()}-${String(d.getDate()).padStart(2,'0')}`; };
const bodies = () => request.mock.calls.map(c => String(c[1]?.body ?? ''));

describe('0.4.0 worker', () => {
  it('reports measured and estimated savings separately in state', async () => {
    const r = await run(message);
    expect(r.ok).toBe(true);
    const s = (r as any).state;
    expect(s.saved.measured).toBeGreaterThan(0);
    expect(s.saved.measured + s.saved.estimated).toBeCloseTo(s.saved.total);
    expect(s.priceCheck).toMatchObject({ stale: expect.any(Boolean) });
    expect(s.capProgress).toMatchObject({ limit: 20 });
  });
  it('starts over from a lessons brief, claims no estimated saving and keeps the split count', async () => {
    fk.thread = [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }];
    const r = await run({ type: 'startOver', provider: 'anthropic' });
    expect(r).toMatchObject({ ok: true, state: { splits: 0 } });
    expect(fk.thread).toHaveLength(1);
    expect(fk.thread[0].text).toContain('Fresh-Start Brief');
    expect(fk.briefAvoided).toBe(0);
    expect(bodies()[0]).toContain('did not work');
    expect(await run({ type: 'startOver', provider: 'openai' })).toMatchObject({ ok: false, code: 'provider-changed' });
  });
  it('pauses Start over on Free past the cap but never stops chat', async () => {
    fk.firstRun = Date.now() - 30 * day;
    fk.spend = { day: dayNow(), month: monthNow(), daySpent: 0, monthSpent: 25 };
    fk.thread = [{ role: 'user', text: 'a' }];
    expect(await run({ type: 'startOver', provider: 'anthropic' })).toMatchObject({ ok: false, code: 'free-limit' });
    expect(await run(message)).toMatchObject({ ok: true });
  });
  it('estimates missed trimming on Free past the cap, and none in the trial', async () => {
    fk.firstRun = Date.now() - 30 * day;
    fk.spend = { day: dayNow(), month: monthNow(), daySpent: 0, monthSpent: 25 };
    fk.thread = [{ role: 'user', text: 'page', attachment: 'x'.repeat(40_000) }, { role: 'assistant', text: 'ok' }];
    const r = await run(message);
    expect((r as any).state.missed).toBeCloseTo(10_000 * 4 / 1e6);
    expect(fk.missed.month).toBe(monthNow());
  });
  it('counts no missed savings in the trial', async () => {
    fk.thread = [{ role: 'user', text: 'page', attachment: 'x'.repeat(40_000) }, { role: 'assistant', text: 'ok' }];
    expect(((await run(message)) as any).state.missed).toBe(0);
  });
  it('counts a missed split only after the first over-size turn, which stands in for the brief', async () => {
    fk.firstRun = Date.now() - 30 * day;
    fk.spend = { day: dayNow(), month: monthNow(), daySpent: 0, monthSpent: 25 };
    fk.thread = long;
    const first = await run(message);
    expect((first as any).state.missed).toBe(0);
    const second = await run(message);
    expect((second as any).state.missed).toBeGreaterThan(0.2);
  });
  it('adds Interview me rules only when asked, and not to briefs', async () => {
    await run({ ...message, skill: 'interview' });
    await run(message);
    const [a, b] = bodies();
    expect(a).toContain('Interview mode');
    expect(b).not.toContain('Interview mode');
  });
  it('records nudges and trial cards, and rejects unknown values', async () => {
    expect((await run({ type: 'nudgeShown', surface: 'plan-bar' })).ok).toBe(true);
    expect(fk.nudges.lastShownAt).toBeGreaterThan(0);
    expect(((await run({ type: 'state' })) as any).state.nudgeQuiet).toBe(true);
    expect((await run({ type: 'nudgeShown', surface: 'popup' as any })).ok).toBe(false);
    expect((await run({ type: 'trialSummaryShown', day: 13 })).ok).toBe(true);
    expect(fk.nudges.trialShown).toEqual([13]);
    await run({ type: 'nudgeDismissed' });
    expect(fk.nudges.dismissedAt).toBeGreaterThan(0);
  });
  it('offers the day 10 trial summary from the worker', async () => {
    fk.firstRun = Date.now() - 9.5 * day;
    expect(((await run({ type: 'state' })) as any).state.trialSummary).toMatchObject({ day: 10, offer: false });
  });
  it('credits an upgrade to its surface only when opted in, and sends nothing', async () => {
    await run({ type: 'setUsageOptIn', on: true });
    await run({ type: 'upgrade', plan: 'personal-monthly', source: 'trial-summary' });
    expect(fk.usage.pendingSource).toBe('trial-summary');
    billing.getUser.mockResolvedValue({ paid: true, subscriptionStatus: 'active' });
    await run({ type: 'refreshPlan' });
    expect(fk.usage.upgrades).toEqual({ 'trial-summary': 1 });
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps nudge memory through a reset so dismissed messages stay dismissed', async () => {
    await run({ type: 'nudgeDismissed' });
    const at = fk.nudges.dismissedAt;
    await run({ type: 'wipe' });
    expect(fk.nudges.dismissedAt).toBe(at);
    expect(fk.usage.optIn).toBe(false);
  });
});
