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

describe('Worker under mock browser storage, license and provider', () => {
  it('migrates an existing install and emits a single invitation across concurrent sends and reset', async () => {
    const [a,b] = await Promise.all([run(message), run(message)]);
    expect(a).toMatchObject({ok:true, event:{invite:true}});
    expect(b).toMatchObject({ok:false, code:'provider-changed'});
    expect(await run(message)).toMatchObject({ok:true, event:{invite:false}});
    expect(fk.thread).toHaveLength(4);
    expect(fk.spend.daySpent).toBeCloseTo(.024);
    await run({type:'wipe'});
    expect(fk.review).toEqual({offered:true, cacheNet:0});
    expect(fk.sealed).toEqual({});
    expect(fk.spend).toBeNull();
  });
  it('defers an early discount until a later successful send', async () => {
    fk.firstRun = Date.now();
    expect(await run(message)).toMatchObject({event:{invite:false}});
    fk.firstRun -= 4 * day;
    request.mockResolvedValue(response(0));
    expect(await run(message)).toMatchObject({event:{invite:true}});
  });
  it('does not count a large estimated avoided context as verified savings', async () => {
    fk.briefAvoided = 500000;
    request.mockResolvedValue(response(0));
    expect(await run(message)).toMatchObject({event:{invite:false}});
    expect(fk.ledger.baseline).toBeGreaterThan(1);
  });
  it('respects voluntary reviews in settings', async () => {
    await run({type:'reviewOpened'});
    expect(await run(message)).toMatchObject({event:{invite:false}});
  });
  it('leaves unrecognized installs alone', async () => {
    Object.assign(chrome.runtime, { id: 'local' });
    expect(await run(message)).toMatchObject({event:{invite:false}});
    expect(fk.review.offered).toBe(false);
  });
  it('stops after a billable automatic brief crosses the daily limit', async () => {
    fk.thread = long;
    fk.cap = {daily:.01, monthly:null};
    expect(await run(message)).toMatchObject({ok:false, code:'over-cap', state:{splits:1}});
    expect(request).toHaveBeenCalledTimes(1);
    expect(fk.spend.daySpent).toBeCloseTo(.012);
    expect(fk.thread).toHaveLength(1);
    expect(fk.thread[0].text).toContain('New brief');
    expect(fk.thread[0].text).not.toContain('draft');
  });
  it('preserves the brief and its cost after a subsequent network failure', async () => {
    fk.thread = long;
    request.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error('offline'));
    expect(await run(message)).toMatchObject({ok:false, error:'offline', state:{splits:1}});
    expect(fk.thread).toHaveLength(1);
    expect(fk.spend.monthSpent).toBeCloseTo(.012);
    expect(await run(message)).toMatchObject({ok:true, event:{split:false}});
    expect(request).toHaveBeenCalledTimes(3);
  });
  it('prevents manual splits past a monthly limit and concurrent sends from bypassing it', async () => {
    fk.cap = {daily:null, monthly:.01};
    const [a,b] = await Promise.all([run(message),run(message)]);
    expect(a).toMatchObject({ok:true, event:{invite:false}});
    expect(b).toMatchObject({ok:false, code:'provider-changed'});
    expect(await run({type:'split',provider:'anthropic'})).toMatchObject({ok:false, code:'over-cap'});
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('blocks unpriced models only when a limit is active', async () => {
    fk.keys[0].model = 'unpriced';
    fk.cap = {daily:5, monthly:null};
    expect(await run(message)).toMatchObject({code:'over-cap'});
    expect(await run({type:'split',provider:'anthropic'})).toMatchObject({code:'over-cap'});
    expect(request).not.toHaveBeenCalled();
    await run({ type:'setCap', cap:{daily:null, monthly:null} });
    expect(await run(message)).toMatchObject({ok:true, event:{invite:false,cost:null}});
  });
  it('allows both calls when below a limit and suppresses the prompt during a split', async () => {
    fk.thread = long;
    fk.cap = {daily:1, monthly:null};
    expect(await run(message)).toMatchObject({ok:true, event:{split:true,invite:false}});
    expect(fk.spend.daySpent).toBeCloseTo(.024);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('never tries an unsupported key or a known key forced to the wrong provider', async () => {
    for (const key of ['xai-test','sk-or-test','sk-ant-api-test']) {
      expect(await run({ type:'addKey', key, provider:'openai' })).toMatchObject({ok:false});
      expect(request).not.toHaveBeenCalled();
    }
    expect(await run({ type:'addKey', key:'sk-or-test' })).toMatchObject({ok:false});
    expect(request).not.toHaveBeenCalled();
  });
  it('separates provider histories, restores the original and clears both on reset', async () => {
    fk.thread = [{role:'user', text:'old history'}];
    fk.briefAvoided = 230;
    fk.sealed.google = 'mock';
    fk.keys.push({provider:'google', model:'gemini-4-carbon', models:[], masked:'masked'});
    const changed = await run({type:'useProvider', choice:'local', provider:'google'});
    expect(changed).toMatchObject({state:{thread:[],active:'google'}});
    expect(JSON.stringify(changed)).not.toContain('old history');
    expect(fk.briefAvoided).toBe(0);
    expect(await run(message)).toMatchObject({code:'provider-changed'});
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ok:true, json:async()=>({candidates:[{content:{parts:[{text:'reply'}]}}]})});
    await run({ ...message, provider:'google' });
    expect(request.mock.calls[0]![1].body).not.toContain('old history');
    await run({type:'useProvider', choice:'local', provider:'anthropic'});
    expect(fk.thread[0].text).toBe('old history');
    expect(fk.briefAvoided).toBe(230);
    await run({type:'wipe'});
    expect(fk.inactive).toEqual({});
    expect(fk.thread).toEqual([]);
  });
  it('treats zero as a pause and leaves settings available', async () => {
    await run({type:'setCap',cap:{daily:0,monthly:null}});
    expect(await run(message)).toMatchObject({code:'over-cap'});
    expect(request).not.toHaveBeenCalled();
    expect(await run({type:'state'})).toMatchObject({ok:true});
  });
});

describe('Conversation transfer', () => {
  beforeEach(() => {
    fk.sealed.google = 'sealed-google';
    fk.sealed.openai = 'sealed-openai';
    fk.keys.push({provider:'google', model:'gemini-4-carbon'}, {provider:'openai', model:'gpt-6.2-sol'});
    fk.thread = [{role:'user', text:'source text', attachment:'private file'}, {role:'assistant',text:'a reply'}];
    fk.briefAvoided = 1234;
    fk.inactive = {google:{thread:[{role:'user',text:'old Google thread'}],briefAvoided:7}};
  });
  it('defaults to manual and requires an explicit decision', async () => {
    expect(await run({type:'state'})).toMatchObject({state:{transfer:'manual'}});
    expect(await run({type:'useProvider',provider:'google'})).toMatchObject({ok:false});
    expect(fk.active).toBe('anthropic');
    expect(request).not.toHaveBeenCalled();
  });
  it('copies text only and sends nothing until the next request, then restores both originals',async () => {
    const moved=await run({type:'useProvider',provider:'google',choice:'carry'});
    expect(moved).toMatchObject({ok:true,state:{carriedFrom:'anthropic'}});
    expect(JSON.stringify(moved)).not.toMatch(/private file|old Google thread|sealed-google/);
    expect(request).not.toHaveBeenCalled();
    expect(fk.briefAvoided).toBe(0);
    await run({...message,provider:'google'});
    const [url, options]=request.mock.calls[0]!;
    expect(url).toContain('generativelanguage.googleapis.com');
    expect(options.body).toContain('source text');
    expect(options.body).toContain('a reply');
    expect(options.body).not.toMatch(/private file|old Google thread/);
    await run({type:'restoreLocal'});
    expect(fk.thread[0].text).toBe('old Google thread');
    expect(fk.briefAvoided).toBe(7);
    await run({type:'useProvider',provider:'anthropic',choice:'local'});
    expect(fk.thread[0].attachment).toBe('private file');
  });
  it('carries a working copy on multiple switches without extra sends and can return to Separate',async () => {
    await run({type:'setTransfer',mode:'auto'});
    for (const provider of ['google','openai','anthropic'] as const) {
      await run({type:'useProvider',provider});
      expect(fk.thread[0].text).toBe('source text');
      expect(fk.thread[0].attachment).toBeUndefined();
    }
    expect(request).not.toHaveBeenCalled();
    await run({type:'setTransfer',mode:'separate'});
    expect(fk.thread[0].attachment).toBe('private file');
    await run({type:'useProvider',provider:'google',choice:'carry'});
    expect(fk.thread[0].text).toBe('old Google thread');
    expect(fk.carriedFrom).toBeNull();
  });
  it('rejects an obsolete dialog even when the same provider is still active',async () => {
    await run(message);
    expect(await run({type:'useProvider',provider:'google',choice:'carry',revision:0})).toMatchObject({ok:false});
    expect(fk.active).toBe('anthropic');
  });
  it('does not share history on key verification, clear resets transfer preferences',async () => {
    await run({type:'setTransfer',mode:'auto'});
    await run({type:'addKey',key:'sk-proj-fake-for-testing'});
    expect(fk.active).toBe('anthropic');
    expect(request.mock.calls[0]![1].body).toBeUndefined();
    await run({type:'useProvider',provider:'google'});
    await run({type:'wipe'});
    expect(fk).toMatchObject({transfer:'manual', carriedFrom:null, inactive:{},thread:[]});
  });
});

describe('Transfer retention and optional provider checks', () => {
  it('keeps a transferred copy when explicitly chosen and leaves the source untouched', async () => {
    fk.thread=[{role:'user',text:'copy me'}];
    fk.sealed.google='mock';
    fk.keys.push({provider:'google', model:'gemini-4-carbon'});
    fk.inactive={google:{thread:[{role:'user',text:'previous'}],briefAvoided:0}};
    await run({type:'useProvider',provider:'google',choice:'carry'});
    await run({type:'keepCopy'});
    expect(fk.carriedFrom).toBeNull();
    await run({type:'useProvider',provider:'anthropic',choice:'local'});
    expect(fk.thread[0].text).toBe('copy me');
    expect(fk.inactive.google.thread[0].text).toBe('copy me');
    expect(request).not.toHaveBeenCalled();
  });
  it('denies optional access when revoked, accepts valid routing keys and rejects management keys',async () => {
    const contains=vi.fn().mockResolvedValue(false);
    Object.assign(chrome,{permissions:{contains}});
    const key='sk-or-v1-fake';
    expect(await run({type:'addKey',key})).toMatchObject({ok:false});
    expect(request).not.toHaveBeenCalled();
    contains.mockResolvedValue(true);
    for(const flag of [true,false]){
      request.mockResolvedValueOnce({ok:true,json:async()=>({data:{is_management_key:flag}})});
      expect(await run({type:'addKey',key})).toMatchObject({ok:!flag});
      expect(Boolean(fk.sealed.openrouter)).toBe(!flag);
    }
    await run({type:'useProvider',provider:'openrouter',choice:'local'});
    contains.mockResolvedValue(false);
    expect(await run({...message,provider:'openrouter'})).toMatchObject({ok:false});
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('tracks xAI reported charges for the cap after connection',async () => {
    Object.assign(chrome,{permissions:{contains:async()=>true}});
    request.mockResolvedValueOnce({ok:true,json:async()=>({data:[{id:'grok-4.7'}]})});
    expect(await run({type:'addKey',key:'xai-fake'})).toMatchObject({ok:true});
    await run({type:'useProvider',provider:'xai'});
    await run({type:'setCap',cap:{daily:.2,monthly:null}});
    request.mockResolvedValueOnce({ok:true,json:async()=>({output:[{type:'message',content:[{type:'output_text',text:'ok'}]}],usage:{cost_in_usd_ticks:2500000000}})});
    expect(await run({...message,provider:'xai'})).toMatchObject({event:{cost:.25}});
    expect(await run({...message,provider:'xai'})).toMatchObject({code:'over-cap'});
  });
});

describe('ExtensionPay transitions with a simulated account', () => {
  it.each(['personal-monthly','personal-yearly'] as const)('opens only the selected %s checkout', async plan => {
    expect(await run({type:'upgrade',plan})).toMatchObject({ok:true});
    expect(billing.openPaymentPage.mock.calls).toEqual([[plan]]);
    expect(fk.license.paid).toBe(false);
  });
  it('rechecks a stale trial before checkout and opens management for an active payer', async () => {
    billing.getUser.mockResolvedValue({paid:true,subscriptionStatus:'active',email:'must-not-forward@example.org'});
    const r = await run({type:'upgrade',plan:'personal-monthly'});
    expect(r.state?.plan.tier).toBe('paid');
    expect(billing.openPaymentPage.mock.calls).toEqual([[]]);
    expect(JSON.stringify([fk,r])).not.toContain('must-not-forward');
  });
  it('shows scheduled cancellation, keeps access through reset and ends access when paid becomes false', async () => {
    fk.firstRun=Date.now()-30*day;
    const end=Date.now()+day;
    billing.getUser.mockResolvedValue({paid:true,subscriptionStatus:'active',subscriptionCancelAt:new Date(end)});
    expect(await run({type:'refreshPlan'})).toMatchObject({state:{billing:{cancelAt:end},plan:{tier:'paid'}}});
    expect(await run({type:'wipe'})).toMatchObject({state:{keys:[],plan:{tier:'paid'}}});
    expect((await run({type:'upgrade'})).ok).toBe(true);
    expect(billing.openPaymentPage.mock.calls).toEqual([[]]);
    billing.getUser.mockResolvedValue({paid:false,subscriptionStatus:'canceled'});
    expect(await run({type:'refreshPlan'})).toMatchObject({state:{billing:{status:'canceled'},plan:{tier:'free'}}});
  });
  it('uses the billing portal for an overdue account', async () => {
    billing.getUser.mockResolvedValue({paid:false,subscriptionStatus:'past_due'});
    const r=await run({type:'upgrade',plan:'personal-yearly'});
    expect(r.state?.billing.status).toBe('past_due');
    expect(r.state?.plan.tier).not.toBe('paid');
    expect(billing.openPaymentPage.mock.calls).toEqual([[]]);
  });
  it('restores without a provider key and drops paid access if later revoked', async () => {
    await run({type:'wipe'});
    await run({type:'restore'});
    expect(billing.openLoginPage).toHaveBeenCalledOnce();
    billing.getUser.mockResolvedValueOnce({paid:true,installedAt:'invalid'});
    expect((await run({type:'refreshPlan'})).state?.plan.tier).toBe('paid');
    expect(fk.license.installedAt).toBeNull();
    expect((await run({type:'refreshPlan'})).state?.plan.tier).toBe('trial');
  });
  it('does not start checkout offline and keeps the last paid state', async () => {
    fk.license.paid=true;
    billing.getUser.mockRejectedValue(new Error('private details'));
    expect(await run({type:'refreshPlan'})).toMatchObject({state:{billing:{stale:true},plan:{tier:'paid'}}});
    const r=await run({type:'upgrade',plan:'personal-yearly'});
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('private details');
    expect(billing.openPaymentPage).not.toHaveBeenCalled();
  });
  it('reports a failed restore without leaking service error text', async () => {
    billing.openLoginPage.mockRejectedValueOnce(new Error('private details'));
    const r=await run({type:'restore'});
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('private details');
  });
});

it('keeps reset defaults empty when connecting with no stored key map', async () => {
  fk={revision:0};
  request.mockResolvedValueOnce({ok:true,json:async()=>({data:[{id:model}]})});
  expect((await run({type:'addKey',key:'sk-ant-api-test-0000'})).ok).toBe(true);
  expect(fk.sealed.anthropic).toBe('sealed');
  await run({type:'wipe'});
  expect(fk.sealed).toEqual({});
});

it('keeps effort local to the selected model and summaries on default', async()=>{
  fk.keys[0].models.push('other');
  expect((await run({type:'setEffort',model,effort:'medium',revision:44})).ok).toBe(false);
  expect((await run({type:'setEffort',model,effort:'none'})).ok).toBe(false);
  expect((await run({type:'setEffort',model,effort:'medium'})).ok).toBe(true);
  expect((await run(message)).ok).toBe(true);
  expect(JSON.parse(request.mock.calls[0]![1].body).output_config).toEqual({effort:'medium'});
  expect((await run({type:'split',provider:'anthropic'})).ok).toBe(true);
  expect(JSON.parse(request.mock.calls[1]![1].body).output_config).toBeUndefined();
  await run({type:'setModel',model:'other'});
  expect((await run({type:'setEffort',model:'other',effort:'low'})).ok).toBe(false);
  await run(message);
  expect(JSON.parse(request.mock.calls[2]![1].body).output_config).toBeUndefined();
  await run({type:'setModel',model});
  expect(fk.keys[0].efforts[model]).toBe('medium');
  await run({type:'setEffort',model,effort:'default'});
  expect(fk.keys[0].efforts).toEqual({});
});
it('refreshes only the active catalog and never switches implicitly',async()=>{
  request.mockResolvedValueOnce({ok:true,json:async()=>({data:[{id:'new-model'}]})});
  expect((await run({type:'refreshModels'})).ok).toBe(true);
  expect(fk.keys[0].model).toBe(model);
  expect(fk.keys[0].models).toEqual(['new-model']);
  expect((await run(message)).ok).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![1].method).toBe('GET');
  expect((await run({type:'setModel',model:'new-model'})).ok).toBe(true);
});
it('retains previous model list if refresh fails',async()=>{
  request.mockRejectedValueOnce(new Error('network'));
  expect((await run({type:'refreshModels'})).ok).toBe(false);
  expect(fk.keys[0].models).toEqual([model]);
});
