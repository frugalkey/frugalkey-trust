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
let allowed = new Set<string>();
let manifest: any = { version: '0.4.0', host_permissions: [] };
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
  allowed = new Set(['https://api.anthropic.com/*', 'https://extensionpay.com/*']);
  manifest = { version: '0.4.0', host_permissions: ['https://api.anthropic.com/*'] };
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
    runtime: { id: 'liedjfldgldecblejjbeidieolfljkhb', getManifest: () => manifest, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
    permissions: { contains: async ({ origins }: { origins: string[] }) => origins.every(o => allowed.has(o)) },
    storage: { local: {
      get: async () => ({ fk: structuredClone(fk) }),
      set: async (data: any) => { fk = structuredClone(data.fk); },
      remove: async () => { fk = undefined; },
    } },
  });
  await import('../src/background');
});
afterEach(() => { vi.unstubAllGlobals(); });


describe('site access', () => {
  it('sends nothing and names the host when provider access is switched off', async () => {
    allowed.delete('https://api.anthropic.com/*');
    const r = await run(message);
    expect(r).toMatchObject({ ok: false, code: 'no-access', state: { missingAccess: ['https://api.anthropic.com/*'] } });
    expect((r as any).error).toMatch(/Allow access/);
    expect(request).not.toHaveBeenCalled();
    expect(await run({ type: 'refreshModels' })).toMatchObject({ ok: false, code: 'no-access' });
    expect(request).not.toHaveBeenCalled();
  });
  it('reports nothing missing when access is on, then sends normally', async () => {
    expect(((await run({ type: 'state' })) as any).state.missingAccess).toEqual([]);
    expect((await run(message)).ok).toBe(true);
  });
  it('flags ExtensionPay access only where the build lists it (Firefox)', async () => {
    allowed.delete('https://extensionpay.com/*');
    expect(((await run({ type: 'state' })) as any).state.missingAccess).toEqual([]);
    manifest.host_permissions.push('https://extensionpay.com/*');
    expect(((await run({ type: 'state' })) as any).state.missingAccess).toEqual(['https://extensionpay.com/*']);
  });
  it('never sends a new key while that provider is blocked', async () => {
    fk.keys = []; fk.sealed = {}; fk.active = null;
    allowed.delete('https://api.openai.com/*');
    expect(await run({ type: 'addKey', key: 'sk-proj-abc' })).toMatchObject({ ok: false, code: 'no-access' });
    expect(request).not.toHaveBeenCalled();
  });
  it('updates the missing list after switching provider', async () => {
    fk.keys.push({ provider: 'google', model: 'gemini-4-carbon', models: ['gemini-4-carbon'], masked: 'g' });
    fk.sealed.google = 'sealed';
    const r = await run({ type: 'useProvider', provider: 'google', choice: 'local' });
    expect((r as any).state.missingAccess).toEqual(['https://generativelanguage.googleapis.com/*']);
  });
});
