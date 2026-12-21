import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { Request, Reply } from '../src/platform/messages';
const billing = vi.hoisted(() => ({ startBackground() {}, getUser: vi.fn(), openPaymentPage: vi.fn(), openLoginPage: vi.fn(), getPlans: vi.fn() }));
vi.mock('extpay', () => ({ default: () => billing }));
vi.mock('../src/platform/vault', () => ({ open: async () => 'mock', seal: async () => 'sealed', wipeVault: async () => {} }));

const day = 86_400_000, claude = 'claude-opus-5-5', gpt = 'gpt-6.2-sol';
const request = vi.fn();
let fk: any;
let listener: (r: Request, sender: object, respond: (r: Reply) => void) => boolean;
const run = (r: any) => new Promise<Reply>(resolve => listener({ revision: fk.revision ?? 0, ...r } as Request, {}, resolve));
const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json, text: async () => (typeof json === 'string' ? json : JSON.stringify(json)) });
const counts = () => request.mock.calls.filter(c => String(c[0]).endsWith('/count_tokens')).length;
const secret = 'only for OpenAI';

beforeEach(async () => {
  vi.resetModules();
  billing.getUser.mockReset().mockResolvedValue({ paid: false });
  billing.getPlans.mockReset().mockResolvedValue([]);
  // One fake that answers each endpoint in kind.
  request.mockReset().mockImplementation(async (u: string) => {
    const url = String(u);
    if (url.endsWith('/count_tokens')) return ok({ input_tokens: 321 });
    if (url.endsWith('/batches')) return ok({ id: 'msgbatch_1', processing_status: 'in_progress' });
    if (url.includes('openai')) return ok({ model: gpt, output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hi' }] }], usage: { input_tokens: 10, output_tokens: 5 } });
    return ok({ model: claude, content: [{ type: 'text', text: 'Answer' }], usage: { input_tokens: 10, output_tokens: 5 } });
  });
  vi.stubGlobal('fetch', request);
  fk = {
    firstRun: Date.now() - 4 * day, active: 'openai', transfer: 'manual', pack: 'general',
    sealed: { anthropic: 'sealed', openai: 'sealed' },
    keys: [{ provider: 'anthropic', model: claude, models: [claude], masked: 'm' }, { provider: 'openai', model: gpt, models: [gpt], masked: 'm' }],
    license: { paid: false, installedAt: null, checkedAt: Date.now() },
    thread: [{ role: 'user', text: secret }, { role: 'assistant', text: 'reply' }],
  };
  vi.stubGlobal('chrome', {
    runtime: { id: 'liedjfldgldecblejjbeidieolfljkhb', getManifest: () => ({ version: '0.6.1' }), onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
    storage: { local: { get: async () => ({ fk: structuredClone(fk) }), set: async (d: any) => { fk = structuredClone(d.fk); }, remove: async () => { fk = undefined; } } },
  });
  await import('../src/background');
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('0.6.1: a transferred chat reaches Claude only when the user sends', () => {
  it('sends nothing on a manual transfer until the next message, then counts', async () => {
    await run({ type: 'useProvider', provider: 'anthropic', choice: 'carry' });
    expect(await run({ type: 'countHistory' })).not.toHaveProperty('count');
    expect(request).not.toHaveBeenCalled();
    await run({ type: 'send', provider: 'anthropic', text: 'go on' });
    expect(await run({ type: 'countHistory' })).toMatchObject({ count: 321 });
  });
  it('sends nothing on an automatic transfer either', async () => {
    fk.transfer = 'auto';
    await run({ type: 'useProvider', provider: 'anthropic' });
    await run({ type: 'countHistory' });
    expect(request).not.toHaveBeenCalled();
  });
  it('still waits after Keep copy, which sends nothing', async () => {
    await run({ type: 'useProvider', provider: 'anthropic', choice: 'carry' });
    await run({ type: 'keepCopy' });
    await run({ type: 'countHistory' });
    expect(request).not.toHaveBeenCalled();
  });
  it('waits again when a chat Claude has seen gains text at another provider', async () => {
    await run({ type: 'useProvider', provider: 'anthropic', choice: 'carry' });
    await run({ type: 'send', provider: 'anthropic', text: 'one' });
    await run({ type: 'useProvider', provider: 'openai', choice: 'carry' });
    await run({ type: 'send', provider: 'openai', text: 'two' });
    await run({ type: 'useProvider', provider: 'anthropic', choice: 'carry' });
    await run({ type: 'countHistory' });
    expect(counts()).toBe(0);
  });
  it("counts Claude's own saved chat when the user returns to it", async () => {
    fk = { ...fk, active: 'anthropic', sharedWith: 'anthropic', thread: [{ role: 'user', text: 'for Claude' }] };
    await run({ type: 'useProvider', provider: 'openai', choice: 'local' });
    await run({ type: 'useProvider', provider: 'anthropic', choice: 'local' });
    expect(await run({ type: 'countHistory' })).toMatchObject({ count: 321 });
  });
  it('does not count a chat saved by an earlier version until Claude gets a message', async () => {
    fk.active = 'anthropic';
    await run({ type: 'countHistory' });
    expect(request).not.toHaveBeenCalled();
  });
  it('treats a queued half-price message as shared', async () => {
    await run({ type: 'useProvider', provider: 'anthropic', choice: 'carry' });
    await run({ type: 'sendLater', provider: 'anthropic', text: 'later' });
    expect(fk.sharedWith).toBe('anthropic');
  });
});
