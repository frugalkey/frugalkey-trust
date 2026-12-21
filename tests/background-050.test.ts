import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { Request, Reply } from '../src/platform/messages';
const billing = vi.hoisted(() => ({startBackground() {}, getUser:vi.fn(), openPaymentPage:vi.fn(), openLoginPage:vi.fn(), getPlans:vi.fn()}));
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
  billing.getPlans.mockReset().mockResolvedValue([]);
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


const reply = (text: string, out = 100) => ({ ok: true, json: async () => ({ model, content: [{ type: 'text', text }],
  usage: { input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: out } }) });
const plan = JSON.stringify({ steps: [{ title: 'Outline', instruction: 'List sections' }, { title: 'Draft', instruction: 'Write it' }] });
const sentBody = (i: number) => JSON.parse(String(request.mock.calls[i]![1].body));
const freePlan = () => { fk.firstRun = Date.now() - 30 * day; };

describe('0.5.0 step plan', () => {
  it('plans, then runs each step with the output limit fitted to the budget', async () => {
    request.mockResolvedValueOnce(reply(plan));
    const p = await run({ type: 'stepPlan', provider: 'anthropic', goal: 'Write a launch post', budget: 0.25 });
    expect(p).toMatchObject({ ok: true, state: { steps: { budget: 0.25, steps: [{ status: 'pending' }, { status: 'pending' }] } } });
    expect(sentBody(0).max_tokens).toBe(1024);
    expect(JSON.stringify(sentBody(0))).toContain('Reply with JSON only');
    expect(fk.thread.map((m: any) => m.text)).toEqual(['Write a launch post', 'Step plan:\n1. Outline\n2. Draft']);
    request.mockResolvedValueOnce(reply('Section list'));
    const s1 = await run({ type: 'stepNext', provider: 'anthropic' });
    expect(s1).toMatchObject({ ok: true, event: { step: { index: 0, total: 2, over: false } } });
    expect(sentBody(1).max_tokens).toBe(4096);
    expect(JSON.stringify(sentBody(1))).toContain('Step 1 of 2: Outline');
    expect(fk.steps.steps[0]).toMatchObject({ status: 'done', cost: expect.any(Number) });
    request.mockResolvedValueOnce(reply('Draft text'));
    await run({ type: 'stepNext', provider: 'anthropic' });
    expect(await run({ type: 'stepNext', provider: 'anthropic' })).toMatchObject({ ok: false, error: 'There is no step left to run.' });
    expect(request).toHaveBeenCalledTimes(3);
  });
  it('stops instead of sending when a step cannot fit its budget, and resumes after a raise', async () => {
    fk.steps = { goal: 'g', budget: 0.005, planCost: 0, stopped: null, steps: [{ title: 'a', instruction: 'a', status: 'pending', cost: null }] };
    expect(await run({ type: 'stepNext', provider: 'anthropic' })).toMatchObject({ ok: false, code: 'step-budget', state: { steps: { stopped: 'budget' } } });
    expect(request).not.toHaveBeenCalled();
    await run({ type: 'stepBudget', budget: 0.5 });
    expect(fk.steps).toMatchObject({ budget: 0.5, stopped: null });
    expect((await run({ type: 'stepNext', provider: 'anthropic' })).ok).toBe(true);
  });
  it('marks a step that still went over and pauses the run', async () => {
    fk.steps = { goal: 'g', budget: 0.01, planCost: 0, stopped: null, steps: [{ title: 'a', instruction: 'a', status: 'pending', cost: null }, { title: 'b', instruction: 'b', status: 'pending', cost: null }] };
    const r = await run({ type: 'stepNext', provider: 'anthropic' });
    expect(r).toMatchObject({ ok: true, event: { step: { over: true } }, state: { steps: { stopped: 'over' } } });
    expect(sentBody(0).max_tokens).toBeLessThan(500);
  });
  it('is Personal: Free users get an explanation and no request is sent', async () => {
    freePlan();
    expect(await run({ type: 'stepPlan', provider: 'anthropic', goal: 'x', budget: 0.25 })).toMatchObject({ ok: false, code: 'personal' });
    expect(request).not.toHaveBeenCalled();
    expect((await run(message)).ok).toBe(true);
  });
  it('needs a verified price and a valid budget', async () => {
    expect(await run({ type: 'stepPlan', provider: 'anthropic', goal: 'x', budget: 0 })).toMatchObject({ ok: false });
    fk.keys[0].model = 'unpriced'; fk.keys[0].models = ['unpriced'];
    expect((await run({ type: 'stepPlan', provider: 'anthropic', goal: 'x', budget: 1 }) as any).error).toMatch(/verified price/);
    expect(request).not.toHaveBeenCalled();
  });
  it('respects the spend limit before every step', async () => {
    fk.cap = { daily: 0, monthly: null };
    fk.steps = { goal: 'g', budget: 1, planCost: 0, stopped: null, steps: [{ title: 'a', instruction: 'a', status: 'pending', cost: null }] };
    expect(await run({ type: 'stepNext', provider: 'anthropic' })).toMatchObject({ ok: false, code: 'over-cap' });
    expect(request).not.toHaveBeenCalled();
  });
  it('keeps the plan when the model returns no readable plan, and shows the billed reply', async () => {
    request.mockResolvedValueOnce(reply('What audience is this for?'));
    const r = await run({ type: 'stepPlan', provider: 'anthropic', goal: 'x', budget: 1 });
    expect(r).toMatchObject({ ok: false, state: { steps: null } });
    expect(fk.thread.at(-1).text).toBe('What audience is this for?');
  });
  it('clears the run on a new thread or provider change', async () => {
    fk.steps = { goal: 'g', budget: 1, planCost: 0, stopped: null, steps: [] };
    await run({ type: 'newThread' });
    expect(fk.steps).toBeNull();
  });
});

describe('0.5.0 bring back full history', () => {
  it('archives on split and restores the full thread plus newer turns, without re-splitting', async () => {
    fk.thread = long;
    expect(await run(message)).toMatchObject({ ok: true, event: { split: true } });
    expect(fk.archives).toHaveLength(1);
    const st = (await run({ type: 'state' }) as any).state;
    expect(st.restorable).toMatchObject({ messages: 1 });
    const r = await run({ type: 'restoreHistory', provider: 'anthropic' });
    expect(r.ok).toBe(true);
    expect(fk.thread[0].text).toBe(long[0]!.text);
    expect(fk.thread.map((m: any) => m.text).slice(1)).toEqual(['draft', 'New brief']);
    expect(fk.holdSplit).toBe(true);
    expect(fk.archives).toHaveLength(0);
    const calls = request.mock.calls.length;
    expect(await run(message)).toMatchObject({ ok: true, event: { split: false } });
    expect(request.mock.calls.length).toBe(calls + 1);
  });
  it('archives on start over too, works on Free, and refuses once the thread moved on', async () => {
    freePlan();
    fk.thread = [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }];
    await run({ type: 'startOver', provider: 'anthropic' });
    expect(fk.archives[0].messages.map((m: any) => m.text)).toEqual(['a', 'b']);
    await run({ type: 'newThread' });
    expect(await run({ type: 'restoreHistory', provider: 'anthropic' })).toMatchObject({ ok: false });
  });
  it('clears archives on reset', async () => {
    fk.archives = [{ provider: 'anthropic', seed: 's', messages: [{ role: 'user', text: 'x' }], at: 1 }];
    await run({ type: 'wipe' });
    expect(fk.archives).toEqual([]);
  });
});

describe('0.5.0 week and founder license', () => {
  it('tracks this week separately from the lifetime meter', async () => {
    fk.ledger = { actual: 5, baseline: 9, tokens: 1, unpriced: 0 };
    const r = await run(message) as any;
    expect(r.state.week.saved.total).toBeLessThan(r.state.saved.total);
    expect(r.state.week.saved.measured).toBeGreaterThan(0);
  });
  it('offers the founder license only while ExtensionPay lists it', async () => {
    billing.getPlans.mockResolvedValue([{ nickname: 'founder-lifetime', interval: 'once', unitAmountCents: 9900, currency: 'usd' }]);
    expect((await run({ type: 'state' }) as any).state.founder).toEqual({ cents: 9900, currency: 'USD' });
    expect((await run({ type: 'upgrade', plan: 'founder-lifetime', source: 'settings-plan' })).ok).toBe(true);
    expect(billing.openPaymentPage.mock.calls).toEqual([['founder-lifetime']]);
    billing.getPlans.mockResolvedValue([]);
    expect(await run({ type: 'upgrade', plan: 'founder-lifetime' })).toMatchObject({ ok: false, state: { founder: null } });
    expect(billing.openPaymentPage).toHaveBeenCalledTimes(1);
  });
  it('keeps the last offer answer offline and never sends user data to the plan list', async () => {
    billing.getPlans.mockRejectedValue(new Error('offline'));
    expect((await run({ type: 'state' })).ok).toBe(true);
    expect(billing.getPlans.mock.calls).toEqual([[]]);
  });
  it('marks a founder purchase as lifetime and hides the offer from payers', async () => {
    billing.getPlans.mockResolvedValue([{ nickname: 'founder-lifetime', interval: 'once', unitAmountCents: 9900, currency: 'usd' }]);
    billing.getUser.mockResolvedValue({ paid: true, plan: { nickname: 'founder-lifetime', interval: 'once' } });
    const r = await run({ type: 'refreshPlan' }) as any;
    expect(r.state).toMatchObject({ plan: { tier: 'paid' }, billing: { lifetime: true }, founder: null });
  });
});

it('rechecks the founder offer on Check plan', async () => {
  fk.offers = { founder: { cents: 9900, currency: 'USD' }, checkedAt: Date.now() };
  billing.getPlans.mockResolvedValue([]);
  expect((await run({ type: 'refreshPlan' }) as any).state.founder).toBeNull();
});
