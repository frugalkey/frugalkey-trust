import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { Request, Reply } from '../src/platform/messages';
const billing = vi.hoisted(() => ({startBackground() {}, getUser:vi.fn(), openPaymentPage:vi.fn(), openLoginPage:vi.fn(), getPlans:vi.fn()}));
vi.mock('extpay', () => ({ default: () => billing }));
const vault = vi.hoisted(() => ({ blocked: false }));
vi.mock('../src/platform/vault', () => ({ open: async () => 'mock', seal: async () => 'sealed',
  wipeVault: async () => { if (vault.blocked) throw new Error('Close other Frugalkey windows, then try again.'); } }));

const day = 86_400_000;
const claude = 'claude-opus-5-5';
const gpt = 'gpt-6.2-sol';
const request = vi.fn();
let fk: any;
let listener: (r: Request, sender: object, respond: (r: Reply) => void) => boolean;
type Fixture<T> = T extends {revision:number} ? Omit<T,'revision'> & {revision?:number} : T;
const run = (r: Fixture<Request>) => new Promise<Reply>(resolve => listener({revision:fk.revision ?? 0, ...r} as Request, {}, resolve));
const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json, text: async () => (typeof json === 'string' ? json : JSON.stringify(json)) });
const fail = (status: number) => ({ ok: false, status, json: async () => ({ error: { message: 'busy' } }) });
const claudeReply = (text = 'Answer', usage: object = { input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 100 }) =>
  ({ model: claude, content: [{ type: 'text', text }], usage });
const gptReply = (tier = 'flex') => ({ model: gpt, service_tier: tier, output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hi' }] }],
  usage: { input_tokens: 1000, output_tokens: 100 } });
const body = (i: number) => JSON.parse(String(request.mock.calls[i]![1].body ?? 'null'));
const url = (i: number) => String(request.mock.calls[i]![0]);
const freePlan = () => { fk.firstRun = Date.now() - 30 * day; };
const useOpenAI = () => { fk.active = 'openai'; fk.sealed = { openai: 'sealed' }; fk.keys = [{ provider: 'openai', model: gpt, models: [gpt], masked: 'm' }]; };

beforeEach(async () => {
  vi.resetModules();
  vault.blocked = false;
  billing.getUser.mockReset().mockResolvedValue({paid:false});
  billing.getPlans.mockReset().mockResolvedValue([]);
  request.mockReset().mockResolvedValue(ok(claudeReply()));
  vi.stubGlobal('fetch', request);
  fk = {
    firstRun: Date.now() - 4 * day, active: 'anthropic', sealed: { anthropic: 'sealed' },
    keys: [{ provider: 'anthropic', model: claude, models: [claude], masked: 'masked' }], pack: 'general',
    license: { paid: false, installedAt: null, checkedAt: Date.now() },
  };
  vi.stubGlobal('chrome', {
    runtime: { id: 'liedjfldgldecblejjbeidieolfljkhb', getManifest: () => ({ version: '0.6.0' }), onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
    storage: { local: {
      get: async () => ({ fk: structuredClone(fk) }),
      set: async (data: any) => { fk = structuredClone(data.fk); },
      remove: async () => { fk = undefined; },
    } },
  });
  await import('../src/background');
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('0.6.0 half price on the flex tier', () => {
  it('sends with the flex tier, bills half and counts the other half as measured savings', async () => {
    useOpenAI();
    request.mockResolvedValueOnce(ok(gptReply()));
    const r = await run({ type: 'send', provider: 'openai', text: 'hello', tier: 'flex' });
    expect(r).toMatchObject({ ok: true, event: { halfPrice: true } });
    expect(body(0).service_tier).toBe('flex');
    const full = (1000 * 2 + 100 * 10) / 1e6;
    expect((r as any).event.cost).toBeCloseTo(full / 2, 10);
    expect(fk.ledger.measured).toBeCloseTo(full / 2, 10);
  });
  it('asks before full price when the flex tier is busy, and never retries on its own', async () => {
    useOpenAI();
    request.mockResolvedValueOnce(fail(429));
    const r = await run({ type: 'send', provider: 'openai', text: 'hello', tier: 'flex' });
    expect(r).toMatchObject({ ok: false, code: 'flex-busy' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(fk.thread ?? []).toEqual([]);
  });
  it('says so when the model has no flex tier', async () => {
    useOpenAI();
    request.mockResolvedValueOnce(fail(400));
    expect(await run({ type: 'send', provider: 'openai', text: 'hello', tier: 'flex' })).toMatchObject({ ok: false, code: 'flex-unavailable' });
  });
  it('claims no discount if the provider served the standard tier', async () => {
    useOpenAI();
    request.mockResolvedValueOnce(ok(gptReply('default')));
    const r = await run({ type: 'send', provider: 'openai', text: 'hello', tier: 'flex' });
    expect((r as any).event.cost).toBeCloseTo((1000 * 2 + 100 * 10) / 1e6, 10);
  });
  it('is a Personal feature, and not offered for Claude', async () => {
    useOpenAI(); freePlan();
    expect(await run({ type: 'send', provider: 'openai', text: 'hello', tier: 'flex' })).toMatchObject({ ok: false, code: 'personal' });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('0.6.0 short answers', () => {
  it('adds the brevity rule to every request, briefs included, and caps chat replies', async () => {
    await run({ type: 'setShort', on: true });
    await run({ type: 'send', provider: 'anthropic', text: 'hello' });
    expect(body(0).system[0].text).toContain('Answer briefly');
    expect(body(0).max_tokens).toBe(1024);
    await run({ type: 'split', provider: 'anthropic' });
    expect(body(1).system[0].text).toBe(body(0).system[0].text);
  });
});

describe('0.6.0 Claude cache timing', () => {
  it('remembers the cache and shows warm and cold costs', async () => {
    const r = await run({ type: 'send', provider: 'anthropic', text: 'hello' });
    expect(r.ok && r.state.cache).toMatchObject({ tokens: 10000, ttl: '5m' });
    expect(r.ok && r.state.cache!.warmCost).toBeCloseTo(10000 * 0.2 / 1e6, 10);
    expect(r.ok && r.state.cache!.coldCost).toBeCloseTo(10000 * 5 / 1e6, 10);
  });
  it('writes the 1-hour cache when chosen and forgets the cache after a split', async () => {
    await run({ type: 'setLongCache', on: true });
    request.mockResolvedValueOnce(ok(claudeReply('A', { input_tokens: 10, cache_creation_input_tokens: 9000, cache_creation: { ephemeral_1h_input_tokens: 9000 }, output_tokens: 5 })));
    const r = await run({ type: 'send', provider: 'anthropic', text: 'hello' });
    expect(body(0).system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(r.ok && r.state.cache?.ttl).toBe('1h');
    const s = await run({ type: 'split', provider: 'anthropic' });
    expect(s.ok && s.state.cache).toBeNull();
  });
});

describe('0.6.0 exact token counts', () => {
  it('counts history with the free endpoint and never sends the draft', async () => {
    fk.thread = [{ role: 'user', text: 'earlier' }, { role: 'assistant', text: 'reply' }]; fk.sharedWith = 'anthropic';
    request.mockResolvedValueOnce(ok({ input_tokens: 321 }));
    const r = await run({ type: 'countHistory' });
    expect(r).toMatchObject({ ok: true, count: 321 });
    expect(url(0)).toBe('https://api.anthropic.com/v1/messages/count_tokens');
    expect(body(0).messages.at(-1).content[0].text).toBe('.');
    expect(await run({ type: 'countHistory' })).toMatchObject({ count: 321 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('0.6.0 send later on Claude', () => {
  const queue = async () => {
    request.mockResolvedValueOnce(ok({ id: 'msgbatch_1', processing_status: 'in_progress' }));
    return run({ type: 'sendLater', provider: 'anthropic', text: 'summarize this' });
  };
  it('queues one request with the chat parameters and holds the thread', async () => {
    const r = await queue();
    expect(r).toMatchObject({ ok: true, state: { batch: { text: 'summarize this' }, halfPrice: 'batch' } });
    expect(url(0)).toBe('https://api.anthropic.com/v1/messages/batches');
    expect(body(0).requests[0].params.messages.at(-1).content[0].text).toBe('summarize this');
    expect(fk.thread ?? []).toEqual([]);
    expect(await run({ type: 'send', provider: 'anthropic', text: 'more' })).toMatchObject({ ok: false, code: 'batch-pending' });
  });
  it('waits while in progress, then adds the reply at half price', async () => {
    await queue();
    request.mockResolvedValueOnce(ok({ processing_status: 'in_progress' }));
    expect(await run({ type: 'checkBatch' })).toMatchObject({ ok: true, state: { batch: { text: 'summarize this' } } });
    const customId = body(0).requests[0].custom_id;
    request.mockResolvedValueOnce(ok({ processing_status: 'ended' }))
      .mockResolvedValueOnce(ok(JSON.stringify({ custom_id: customId, result: { type: 'succeeded', message: claudeReply('Done', { input_tokens: 2000, output_tokens: 100 }) } })));
    const r = await run({ type: 'checkBatch' });
    expect(r).toMatchObject({ ok: true, event: { text: 'Done', halfPrice: true }, state: { batch: null } });
    expect((r as any).event.cost).toBeCloseTo((2000 * 4 + 100 * 20) / 1e6 / 2, 10);
    expect(fk.thread.map((m: any) => m.text)).toEqual(['summarize this', 'Done']);
  });
  it('gives the message back when the batch fails or is canceled', async () => {
    await queue();
    request.mockResolvedValueOnce(ok({ processing_status: 'ended' }))
      .mockResolvedValueOnce(ok(JSON.stringify({ custom_id: body(0).requests[0].custom_id, result: { type: 'expired' } })));
    expect(await run({ type: 'checkBatch' })).toMatchObject({ ok: false, code: 'batch-failed', draft: 'summarize this', state: { batch: null } });
    await queue();
    request.mockResolvedValueOnce(ok({ processing_status: 'in_progress' })).mockResolvedValueOnce(ok({ processing_status: 'canceling' }));
    const c = await run({ type: 'cancelBatch' });
    expect(c).toMatchObject({ ok: true, draft: 'summarize this', state: { batch: null } });
    expect(url(request.mock.calls.length - 1)).toMatch(/\/cancel$/);
  });
  it('is a Personal feature', async () => {
    freePlan();
    expect(await run({ type: 'sendLater', provider: 'anthropic', text: 'x' })).toMatchObject({ ok: false, code: 'personal' });
  });
});

describe('0.6.0 audit fixes', () => {
  const pause = () => new Promise(r => setTimeout(r, 0));
  it('keeps the panel responsive while a half-price request waits, and holds the thread', async () => {
    useOpenAI();
    let finish: (v: unknown) => void = () => {};
    request.mockImplementationOnce(() => new Promise(res => { finish = res; }));
    const slow = run({ type: 'send', provider: 'openai', text: 'slow one', tier: 'flex' });
    await pause(); await pause();
    expect(await run({ type: 'state' })).toMatchObject({ ok: true });
    expect(await run({ type: 'send', provider: 'openai', text: 'meanwhile' })).toMatchObject({ ok: false, code: 'batch-pending' });
    finish(ok(gptReply()));
    expect(await slow).toMatchObject({ ok: true, event: { halfPrice: true } });
    expect(fk.thread.map((m: any) => m.text)).toEqual(['slow one', 'Hi']);
    expect(fk.inflight).toBeNull();
  });
  it('claims Gemini\'s discount only when its header confirms the flex tier', async () => {
    fk.active = 'google'; fk.sealed = { google: 'sealed' };
    fk.keys = [{ provider: 'google', model: 'gemini-4-neon', models: ['gemini-4-neon'], masked: 'm' }];
    const gem = (tier?: string) => ({ ok: true, status: 200, headers: new Headers(tier ? { 'x-gemini-service-tier': tier } : {}),
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'G' }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 } }) });
    const full = (1000 * 3 + 100 * 15) / 1e6;
    request.mockResolvedValueOnce(gem('flex'));
    expect((await run({ type: 'send', provider: 'google', text: 'a', tier: 'flex' }) as any).event.cost).toBeCloseTo(full / 2, 10);
    request.mockResolvedValueOnce(gem());
    const r = await run({ type: 'send', provider: 'google', text: 'b', tier: 'flex' }) as any;
    expect(r.event.cost).toBeCloseTo(full, 10);
    expect(r.event.halfPrice).toBeUndefined();
    expect(body(0).service_tier).toBe('flex');
  });
  it('does not split at full price in half-price mode; it suggests a split instead', async () => {
    useOpenAI();
    fk.thread = [{ role: 'user', text: 'x'.repeat(250000) }, { role: 'assistant', text: 'ok' }];
    request.mockResolvedValueOnce(ok(gptReply()));
    const r = await run({ type: 'send', provider: 'openai', text: 'next', tier: 'flex' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: true, event: { split: false, suggestSplit: true } });
  });
  it('keeps a queued batch when Anthropic does not confirm the cancel', async () => {
    request.mockResolvedValueOnce(ok({ id: 'msgbatch_1' }));
    await run({ type: 'sendLater', provider: 'anthropic', text: 'later' });
    request.mockResolvedValueOnce(ok({ processing_status: 'in_progress' })).mockResolvedValueOnce(fail(503));
    expect(await run({ type: 'cancelBatch' })).toMatchObject({ ok: false });
    expect(fk.batch?.id).toBe('msgbatch_1');
    expect(await run({ type: 'addKey', key: 'sk-ant-api03-' + 'a'.repeat(90) })).toMatchObject({ ok: false, code: 'batch-pending' });
  });
  it('keeps the cache lifetime on pure reads and forgets the cache when the prefix changes', async () => {
    request.mockResolvedValueOnce(ok(claudeReply('A', { input_tokens: 10, cache_creation_input_tokens: 9000, output_tokens: 5 })));
    await run({ type: 'send', provider: 'anthropic', text: 'one' });
    await run({ type: 'setLongCache', on: true });
    const r = await run({ type: 'send', provider: 'anthropic', text: 'two' });
    expect(r.ok && r.state.cache?.ttl).toBe('5m');
    const p = await run({ type: 'setPack', pack: 'coding' as any });
    expect(p.ok && p.state.cache).toBeNull();
  });
  it('erases nothing when another window blocks the vault wipe', async () => {
    vault.blocked = true;
    const before = fk.firstRun;
    expect(await run({ type: 'wipe' })).toMatchObject({ ok: false, error: expect.stringMatching(/Close other Frugalkey windows/) });
    expect(fk.firstRun).toBe(before);
    expect(fk.sealed).toEqual({ anthropic: 'sealed' });
  });
});
