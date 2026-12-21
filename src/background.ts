import { levels } from './core/effort';
import { cacheDiscount, reviewDue, reviewLink, type ReviewProgress } from './core/reviews';
import { activate, restoreLocal, validMode, type Conversations } from './core/transfer';
import ExtPay from 'extpay';
import { ADAPTERS, FLEX_PROVIDERS } from './adapters';
import { anthropic } from './adapters/anthropic';
import { batchOutcome, cacheView, FLEX_TIMEOUT_MS, HALF, newCustomId, type CacheMark, type PendingBatch } from './core/tiers';
import { detectProvider, maskKey, providerById } from './core/detect';
import { LESSONS_INSTRUCTION, SHORT_MAX, SHORT_RULE, skillRules, systemPrompt, type PackId, type SkillId } from './core/rules';
import { actualCost, avoidedCost, emptyLedger, priceCheck, priceFor, record, recordWeek, savedBreakdown, thisWeek, type Ledger, type WeekLedger } from './core/savings';
import { addMissed, BRIEF_TOKENS, capProgress, emptyNudges, isSurface, missedThisMonth, nudgeQuiet, trialSummary, trialSummaryDay, type Missed, type NudgeState } from './core/conversion';
import { afterReport, count, dueReport, emptyUsage, onInterview, onSend, onShown, onSplit, onStartOver, onUpgradeClick, onUpgraded, setOptIn, USAGE_ENDPOINT, type UsageReport, type UsageTotals } from './core/usage';
import { LICENSE_TTL, planFor, type Plan } from './core/plan';
import { addSpend, checkCap, rollover, type SpendCap, type SpendState } from './core/spendcap';
import { BRIEF_INSTRUCTION, DEFAULT_SPLIT, estimateTokens, messageTokens, shouldSplit, startFromBrief, threadSize, trimForSend } from './core/threads';
import { fitOutput, nextStep, parsePlan, PLAN_INSTRUCTION, PLAN_OUTPUT, stepMessage, validBudget, type StepRun } from './core/steps';
import { archive, historyTokens, restorable, restore, type Archived } from './core/history';
import { founderOffer, FOUNDER_PLAN, isLifetime, noOffers, OFFERS_TTL, type Offers } from './core/offers';
import type { ChatMessage, ChatRequestOptions, HttpRequest, Price, ProviderId, Usage } from './core/types';
import type { KeyInfo, PublicState, Reply, Request } from './platform/messages';
import { open, seal, wipeVault } from './platform/vault';

const api: typeof chrome = (globalThis as any).browser ?? chrome;
const MAX_OUT = 4096;

// License checks go to ExtensionPay only. Must run at the top level of the worker.
const extpay = ExtPay('frugalkey');
extpay.startBackground();

interface Stored extends Conversations {
  review: ReviewProgress;
  sealed: Partial<Record<ProviderId, string>>;
  keys: KeyInfo[];

  pack: PackId | null;
  auto: boolean;
  cap: SpendCap;
  spend: SpendState | null;
  ledger: Ledger;

  splits: number;
  /** Epoch ms of first run; starts the 14-day trial. */
  firstRun: number | null;
  /** Last license answer from ExtensionPay, cached so the panel opens instantly and works offline. */
  license: PublicState['billing'] & { paid: boolean; installedAt: number | null; checkedAt: number };

  /** Estimated savings Free paused this month (0.4.0). */
  missed: Missed | null;
  /** The first over-size turn while splitting is paused stands in for the brief's own cost, so it counts nothing. */
  missedSplitPrimed: boolean;
  nudges: NudgeState;
  usage: UsageTotals;

  /** 0.5.0: the current step plan, if any. */
  steps: StepRun | null;
  /** 0.5.0: full threads replaced by a brief, kept on this device. */
  archives: Archived[];
  /** 0.5.0: a restored thread is not split again automatically until the user starts over or splits. */
  holdSplit: boolean;
  week: WeekLedger | null;
  offers: Offers;

  /** 0.6.0: short answers (a brevity rule and a lower output cap). */
  short: boolean;
  /** 0.6.0: write Claude's prompt cache with the 1-hour lifetime. */
  longCache: boolean;
  /** 0.6.0: when Claude's prompt cache was last written or read, and how big it is. */
  cache: CacheMark | null;
  /** 0.6.0: a Claude message queued at half price through the Batch API. */
  batch: PendingBatch | null;
  /** 0.6.0: a half-price (flex) request is waiting on the provider; the thread holds until it returns. */
  inflight: { at: number; revision: number } | null;
}

const DEFAULTS: Stored = {
  review: { cacheNet: 0, offered: false },
  sealed: {}, keys: [], active: null, pack: null, auto: true,
  cap: { daily: null, monthly: null }, spend: null, ledger: emptyLedger(),
  transfer: 'manual', carriedFrom: null, revision: 0,
  thread: [], inactive: {}, briefAvoided: 0, sharedWith: null, splits: 0,
  firstRun: null, license: { paid: false, installedAt: null, checkedAt: 0 },
  missed: null, missedSplitPrimed: false, nudges: emptyNudges(), usage: emptyUsage(),
  steps: null, archives: [], holdSplit: false, week: null, offers: noOffers(),
  short: false, longCache: false, cache: null, batch: null, inflight: null,
};

async function load(): Promise<Stored> {
  const got = await api.storage.local.get('fk');
  const s: Stored = { ...DEFAULTS, ...(got.fk ?? {}) };
  if (!s.firstRun) { s.firstRun = Date.now(); await api.storage.local.set({ fk: s }); }
  return s;
}

function planOf(s: Stored): Plan {
  const started = Math.min(s.firstRun ?? Date.now(), s.license.installedAt ?? Infinity);
  return planFor({ paid: s.license.paid, startedAt: started, monthSpent: rollover(s.spend).monthSpent });
}

/** Ask ExtensionPay whether this browser has paid. Keeps the cached answer if offline. */
async function refreshLicense(s: Stored, force = false): Promise<boolean> {
  if (!force && Date.now() - s.license.checkedAt < LICENSE_TTL) return true;
  try {
    const u = await extpay.getUser();
    if (typeof u.paid !== 'boolean') throw new Error('Invalid plan response');
    const installed = u.installedAt ? +new Date(u.installedAt) : NaN;
    const cancelAt = u.subscriptionCancelAt ? +new Date(u.subscriptionCancelAt) : NaN;
    const status = u.subscriptionStatus;
    if (u.paid && !s.license.paid) s.usage = onUpgraded(s.usage);
    s.license = { paid: u.paid, checkedAt: Date.now(),
      installedAt: Number.isFinite(installed) ? installed : s.license.installedAt,
      status: status === 'active' || status === 'past_due' || status === 'canceled' ? status : undefined,
      cancelAt: Number.isFinite(cancelAt) && cancelAt > 0 ? cancelAt : undefined,
      lifetime: isLifetime(u as any) || undefined };
    await save(s);
    return true;
  } catch {
    s.license = { ...s.license, stale: true };
    return false;
  }
}
const save = (s: Stored) => api.storage.local.set({ fk: s });

/** Ask ExtensionPay which plans are on sale. Sends nothing about the user. Keeps the last answer if offline. */
async function refreshOffers(s: Stored, force = false): Promise<void> {
  if (!force && Date.now() - s.offers.checkedAt < OFFERS_TTL) return;
  try { s.offers = { founder: founderOffer(await extpay.getPlans()), checkedAt: Date.now() }; await save(s); }
  catch { /* keep the last answer */ }
}

// ---------- Site access ----------
// Users can switch off an extension's access to a site at any time (Firefox: about:addons;
// Chrome and Edge: site access settings). Requests then fail with a network error, so check
// first and tell the panel exactly which access to ask for again.
const LICENSE_HOST = 'https://extensionpay.com/*';
let missingAccess: string[] = [];

/** Optional providers (xAI, OpenRouter) count as not granted when access can't be confirmed. */
async function granted(origin: string, assume = true): Promise<boolean> {
  try { return api.permissions?.contains ? await api.permissions.contains({ origins: [origin] }) : assume; }
  catch { return assume; }
}

/** Access this browser needs right now: the active provider's API host, plus ExtensionPay where the build lists it (Firefox). */
async function refreshAccess(s: Stored): Promise<void> {
  let declared: string[] = [];
  try { declared = (api.runtime.getManifest?.() as any)?.host_permissions ?? []; } catch { /* tests */ }
  const needed = [...(s.active ? [providerById(s.active).hostPermission] : []), ...(declared.includes(LICENSE_HOST) ? [LICENSE_HOST] : [])];
  const missing: string[] = [];
  for (const o of needed) if (!(await granted(o))) missing.push(o);
  missingAccess = missing;
}

const noAccess = (name: string) => Object.assign(
  new Error(`Frugalkey's access to ${name} is turned off, so nothing was sent. Use Allow access at the top of the panel, then try again.`),
  { code: 'no-access' as const });

function publicState(s: Stored): PublicState {
  const k = s.keys.find(x => x.provider === s.active);
  return {
    revision: s.revision, transfer: s.transfer, carriedFrom: s.carriedFrom,
    keys: s.keys, active: s.active, pack: s.pack, auto: s.auto, cap: s.cap,
    spend: rollover(s.spend), ledger: s.ledger, thread: s.thread, splits: s.splits,
    priced: !!(k && s.active && priceFor(s.active, k.model)?.verified),
    plan: planOf(s),
    billing: {status:s.license.status, cancelAt:s.license.cancelAt, stale:s.license.stale, lifetime:s.license.lifetime},
    ...conversionState(s, k),
    steps: s.steps,
    restorable: (() => { const a = !s.carriedFrom ? restorable(s.archives, s.active, s.thread) : null; return a ? { tokens: historyTokens(a), messages: a.messages.length } : null; })(),
    holdSplit: s.holdSplit,
    week: (() => { const w = thisWeek(s.week); return { week: w.week, saved: savedBreakdown(w.ledger) }; })(),
    founder: s.license.paid ? null : s.offers.founder,
    missingAccess,
    short: s.short,
    longCache: s.longCache,
    cache: k && s.active ? cacheView(s.cache, s.active, k.model, priceFor(s.active, k.model), s.longCache) : null,
    batch: s.batch ? { at: s.batch.at, text: s.batch.text } : null,
    halfPrice: s.active === 'anthropic' ? 'batch' : s.active && FLEX_PROVIDERS.includes(s.active) ? 'flex' : null,
  };
}

/** Step plan and the founder license are Personal features; the trial includes them. */
const personal = (s: Stored) => planOf(s).tier !== 'free';

function conversionState(s: Stored, k: KeyInfo | undefined): Pick<PublicState, 'saved' | 'capProgress' | 'missed' | 'priceCheck' | 'trialSummary' | 'nudgeQuiet' | 'usageOptIn' | 'usageAvailable'> {
  const plan = planOf(s);
  const saved = savedBreakdown(s.ledger);
  const day = trialSummaryDay(plan, s.nudges.trialShown);
  const started = Math.min(s.firstRun ?? Date.now(), s.license.installedAt ?? Infinity);
  return {
    saved,
    capProgress: plan.tier === 'paid' ? null : capProgress(rollover(s.spend).monthSpent),
    missed: plan.tier === 'free' ? missedThisMonth(s.missed) : 0,
    priceCheck: k && s.active ? priceCheck(s.active, k.model) : null,
    trialSummary: day ? trialSummary(day, saved, s.ledger.actual, started) : null,
    nudgeQuiet: nudgeQuiet(plan, s.nudges),
    usageOptIn: s.usage.optIn,
    usageAvailable: USAGE_ENDPOINT != null,
  };
}

async function call(req: HttpRequest, timeoutMs?: number, asText = false, meta?: { headers?: Headers }): Promise<any> {
  // Only the provider that owns this key is ever contacted; the host is fixed in the adapter.
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  let res: Response;
  try { res = await fetch(req.url, { redirect: 'error', credentials:'omit', method: req.method, headers: req.headers, body: req.body, ...(ctl ? { signal: ctl.signal } : {}) }); }
  catch (e) {
    if (ctl?.signal.aborted) throw Object.assign(new Error('The request took too long.'), { timeout: true });
    throw e;
  }
  finally { if (timer) clearTimeout(timer); }
  if (meta) meta.headers = res.headers;
  if (asText && res.ok) return res.text();
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = res.status === 401 || res.status === 403
      ? 'The provider declined access. Check your key and model permissions.'
      : `The provider could not complete the request (HTTP ${res.status}).`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return json;
}

function pickModel(id: ProviderId, models: string[]): string {
  const preferred = providerById(id).preferredModels.find(m => models.includes(m));
  return preferred ?? models[0] ?? providerById(id).preferredModels[0] ?? '';
}

async function addKey(s: Stored, raw: string, forced?: ProviderId): Promise<Reply> {
  const key = raw.trim();
  const d = detectProvider(key);
  // Refused keys are never stored or sent, even if the user picks a provider by hand.
  if (d.kind === 'refused')
    return { ok: false, code: 'refused-key', error: d.reason === 'admin'
      ? `This is an admin key, which can't run models. Create a regular API key in your ${providerById(d.provider).name} console.`
      : `This isn't an API key. Frugalkey only works with API keys from your ${providerById(d.provider).name} console, never with app or subscription sign-ins.` };
  if (!forced && d.kind !== 'match') return { ok: false, code: 'unknown-key', error: 'This key format is not recognized. Pick the provider it came from.' };
  const provider = forced ?? (d as { provider: ProviderId }).provider;
  if (!providerById(provider).atLaunch || (d.kind === 'match' && !d.ambiguous && d.provider !== provider))
    return { ok: false, code: 'refused-key', error: 'This key cannot be used with the selected provider. Check the provider and key.' };
  const config = providerById(provider);
  if (config.optional && !config.prefixes.some(p => key.startsWith(p)))
    return {ok:false, code:'refused-key', error:'Check this key and allow access to the selected provider.'};
  // The key is never sent until this browser allows Frugalkey to reach that provider.
  if (!(await granted(config.hostPermission, !config.optional)))
    return {ok:false, code:'no-access', error:`Allow access to ${config.name} to connect this key. Nothing was sent.`};
  const a = ADAPTERS[provider];
  let models: string[];
  try {
    models = a.parseModels(await call(a.verifyRequest(key)));
    if (config.optional && !models.length)
      return {ok:false, error:`This key has no access to ${config.preferredModels[0]}.`};
  } catch (e: any) {
    // An ambiguous sk- key is tried against OpenAI only. If that fails, ask; never try other providers.
    if (d.kind === 'match' && d.ambiguous && !forced)
      return { ok: false, code: 'ambiguous-failed', error: 'OpenAI did not accept this key. Which service is it from?' };
    return { ok: false, code: 'http', error: `Could not verify the ${config.name} key. Use a standard inference key and check model access.` };
  }
  s.sealed = { ...s.sealed, [provider]: await seal(key) };
  const info: KeyInfo = { provider, masked: maskKey(key), models, model: pickModel(provider, models) };
  s.keys = [...s.keys.filter(k => k.provider !== provider), info];
  // Adding another key does not itself authorize a conversation transfer.
  if (!s.active) activate(s, provider);
  else s.revision++;
  await save(s);
  return { ok: true, state: publicState(s) };
}

// Both the brief and the follow-up message are separately billed requests.
function blocked(s: Stored): Reply | null {
  s.spend = rollover(s.spend);
  const capped = checkCap(s.cap, s.spend);
  if (!capped.ok)
    return { ok: false, code: 'over-cap', error: `Your ${capped.which} limit of $${capped.limit.toFixed(2)} has been reached. Check Settings or wait for it to reset.`, state: publicState(s) };
  if (s.active && (s.cap.daily != null || s.cap.monthly != null) && !publicState(s).priced)
    return { ok: false, code: 'over-cap', error: 'A spend limit is on. Choose a model with verified prices in Settings before sending.', state: publicState(s) };
  return null;
}

interface Prepared { key: string; opts: ChatRequestOptions; avoided: number; price: Price | null; provider: ProviderId }

/** Everything a request needs, shared by chat, token counting and send later so all three build the same prefix. */
async function prepare(s: Stored, messages: ChatMessage[], brief = false, skill: SkillId | null = null, maxOut = MAX_OUT, tier: 'flex' | null = null): Promise<Prepared> {
  if (!s.active) throw Object.assign(new Error('Add a key first.'), { code: 'no-key' });
  const info = s.keys.find(k => k.provider === s.active)!;
  if (info.unavailable)
    throw new Error('The current model is no longer listed. Choose a model in Settings.');
  const config = providerById(s.active);
  if (!(await granted(config.hostPermission, !config.optional))) { missingAccess = [...new Set([...missingAccess, config.hostPermission])]; throw noAccess(config.name); }
  const key = await open(s.sealed[s.active]!);
  const plan = planOf(s);
  const { messages: trimmed, avoided } = plan.savingsOn ? trimForSend(messages) : { messages, avoided: 0 };
  const selected = info.efforts?.[info.model];
  const effort = !brief && selected && levels(s.active,info.model).includes(selected) ? selected : undefined;
  // Short answers goes in every request's system prompt, briefs included, so the cached prefix stays the same.
  const rules = [...(brief ? [] : skillRules(skill)), ...(s.short ? [SHORT_RULE] : [])];
  const opts: ChatRequestOptions = {
    model: info.model, effort, system: systemPrompt(s.pack ?? 'general', rules), messages: trimmed,
    maxOutputTokens: s.short && !brief ? Math.min(maxOut, SHORT_MAX) : maxOut,
    ...(tier ? { tier } : {}),
    ...(s.active === 'anthropic' && s.longCache ? { cacheTtl: '1h' as const } : {}),
  };
  return { key, opts, avoided, price: priceFor(s.active, info.model), provider: s.active };
}

/** Record one billed call: ledger, week, spend, review progress, usage totals and Free's missed savings. */
function settle(s: Stored, provider: ProviderId, u: Usage, messages: ChatMessage[], avoided: number, brief: boolean, price: Price | null): { cost: number | null; tokens: number; avoided: number } {
  const plan = planOf(s);
  const cost = actualCost(u, price);
  if (!s.review.offered && cost != null && cost > 0)
    s.review = { ...s.review, cacheNet: s.review.cacheNet + cacheDiscount(u, price) };
  const totalAvoided = avoided + s.briefAvoided;
  const before = savedBreakdown(s.ledger);
  s.ledger = record(s.ledger, u, price, totalAvoided);
  s.week = recordWeek(s.week, u, price, totalAvoided);
  if (!brief) {
    const after = savedBreakdown(s.ledger);
    s.usage = count(s.usage, onSend(provider, after.measured - before.measured, after.estimated - before.estimated));
  }
  // Free past the cap: what trimming and splitting would have kept out of this request. Estimated, shown as "about".
  if (!plan.savingsOn && plan.tier === 'free' && !brief && u.billed !== 0) {
    let would = trimForSend(messages).avoided;
    if (shouldSplit(s.thread, DEFAULT_SPLIT)) {
      if (s.missedSplitPrimed) would += Math.max(0, threadSize(s.thread) - BRIEF_TOKENS);
      else s.missedSplitPrimed = true;
    }
    s.missed = addMissed(s.missed, avoidedCost(would, price) ?? 0);
  }
  if (cost != null) s.spend = addSpend(rollover(s.spend), cost);
  return { cost, tokens: u.uncachedInput + u.cacheWrite + u.cacheRead + u.output, avoided: totalAvoided };
}

/** Claude only: remember when the prompt cache was last touched, so the panel can show what the next message costs. */
function markCache(s: Stored, provider: ProviderId, model: string, u: Usage) {
  if (provider !== 'anthropic') return;
  const tokens = u.cacheRead + u.cacheWrite;
  if (!tokens) return;
  // The lifetime is set by what was written. A pure read refreshes the entry it read, so its lifetime stays.
  const same = s.cache && s.cache.provider === provider && s.cache.model === model ? s.cache : null;
  const ttl = u.cacheWrite1h ? '1h' : u.cacheWrite ? '5m' : same?.ttl ?? '5m';
  s.cache = { provider, model, at: Date.now(), ttl, tokens };
}

const flexError = (code: 'flex-busy' | 'flex-unavailable', message: string) => Object.assign(new Error(message), { code });

/** Half price never falls back to full price on its own: the person decides. */
function flexFailure(e: any): Error {
  if (e?.timeout)
    return flexError('flex-busy', "Half price took longer than 4.5 minutes, so Frugalkey stopped waiting. The provider may still finish it and bill it at half price. Send at full price, or try half price later.");
  if (e?.status === 429 || e?.status === 503 || e?.status === 408)
    return flexError('flex-busy', 'Half-price capacity is busy right now, so nothing was sent at full price. Send at full price, or try half price again later.');
  if (e?.status === 400 || e?.status === 404)
    return flexError('flex-unavailable', "This model doesn't offer half price. Send at full price, or choose another model in Settings.");
  return e;
}

/** The tier the provider says it used. Gemini reports it only in a response header. */
function servedTier(provider: ProviderId, result: { servedTier?: string }, headers?: Headers): string | undefined {
  if (provider === 'google') return headers?.get('x-gemini-service-tier')?.toLowerCase() ?? undefined;
  return result.servedTier?.toLowerCase();
}

async function chat(s: Stored, messages: ChatMessage[], brief=false, skill: SkillId | null = null, maxOut = MAX_OUT, tier: 'flex' | null = null): Promise<{ text: string; cost: number | null; tokens: number; avoided: number }> {
  const p = await prepare(s, messages, brief, skill, maxOut, tier);
  const a = ADAPTERS[p.provider];
  let result;
  const meta: { headers?: Headers } = {};
  try { result = a.parseChat(await call(a.chatRequest(p.key, p.opts), tier ? FLEX_TIMEOUT_MS : undefined, false, meta)); }
  catch (e: any) { throw tier ? flexFailure(e) : e; }
  const u: Usage = { ...result.usage };
  // A discount is claimed only when the provider confirms the flex tier served the request.
  if (tier && servedTier(p.provider, result, meta.headers) === 'flex' && u.billed == null) u.tierDiscount = HALF;
  markCache(s, p.provider, p.opts.model, u);
  const r = settle(s, p.provider, u, messages, p.avoided, brief, p.price);
  s.sharedWith = p.provider;
  return { text: result.text, ...r };
}

async function split(s: Stored, lessons = false): Promise<void> {
  const r = await chat(s, [...s.thread, { role: 'user', text: lessons ? LESSONS_INSTRUCTION : BRIEF_INSTRUCTION }], true);
  if (!r.text.trim()) {
    await save(s);
    throw new Error('No summary was returned. The original thread was kept. Check provider usage before retrying.');
  }
  const fresh = startFromBrief(s.thread, r.text, lessons ? 'Fresh-Start Brief' : 'Carry-Over Brief');
  if (s.active) s.archives = archive(s.archives, { provider: s.active, seed: fresh.messages[0]!.text, messages: s.thread, at: Date.now() });
  s.thread = fresh.messages;
  s.holdSplit = false;
  // The old thread's cache is useless to the new one.
  s.cache = null;
  // A restart claims no estimated saving: the user might otherwise have opened an empty chat instead.
  s.briefAvoided = lessons ? 0 : fresh.avoidedPerTurn;
  s.missedSplitPrimed = false;
  if (lessons) s.usage = count(s.usage, onStartOver);
  else { s.splits += 1; s.usage = count(s.usage, onSplit); }
  s.revision++;
}

async function send(s: Stored, text: string, attachment?: string, skill: SkillId | null = null): Promise<Reply> {
  const denial = blocked(s);
  if (denial) return denial;

  let didSplit = false;
  const savingsOn = planOf(s).savingsOn;
  if (savingsOn && s.auto && !s.holdSplit && shouldSplit(s.thread, DEFAULT_SPLIT)) {
    await split(s);
    // Commit the billable brief even if the next call is blocked or fails.
    await save(s);
    didSplit = true;
    const afterBrief = blocked(s);
    if (afterBrief) return afterBrief;
  }

  const pending: ChatMessage[] = [...s.thread, { role: 'user', text, ...(attachment ? { attachment } : {}) }];
  let r;
  if (skill === 'interview' && !s.thread.length) s.usage = count(s.usage, onInterview);
  try { r = await chat(s, pending, false, skill); }
  catch (e: any) {
    return { ok: false, error: e.message, code: e.code ?? 'http', state: publicState(s) };
  }
  if (!r.text.trim()) {
    await save(s);
    return {ok:false, error:'The provider returned no text. Check your usage before retrying.', state:publicState(s)};
  }
  s.thread = [...pending, { role: 'assistant', text: r.text }];
  s.revision++;
  const suggestSplit = planOf(s).savingsOn && !s.auto && !s.holdSplit && shouldSplit(s.thread, DEFAULT_SPLIT);
  // One invitation, consumed before responding. Never interrupt a split or limit warning.
  const invite = !!r.text && !suggestSplit && !didSplit && !blocked(s) && r.cost != null &&
    !!reviewLink(api.runtime.id) && reviewDue(s.review, s.firstRun);
  if (invite) s.review = { ...s.review, offered: true };
  await save(s);
  return {
    ok: true, state: publicState(s),
    event: { text: r.text, tokens: r.tokens, cost: r.cost, split: didSplit, suggestSplit, invite },
  };
}

// ---------- Send later at half price (0.6.0, Personal, Claude) ----------

async function sendLater(s: Stored, text: string, attachment?: string): Promise<Reply> {
  if (!personal(s))
    return { ok: false, code: 'personal', error: 'Half price is a Personal feature. Your chat keeps working as usual.', state: publicState(s) };
  if (s.active !== 'anthropic')
    return { ok: false, error: 'Send later works with Claude keys.', state: publicState(s) };
  const denial = blocked(s);
  if (denial) return denial;
  // No automatic split here: its brief would bill at full price. The reply suggests a split instead.
  const queued: ChatMessage[] = [...s.thread, { role: 'user', text, ...(attachment ? { attachment } : {}) }];
  const customId = newCustomId();
  let json: any;
  try {
    const p = await prepare(s, queued);
    json = await call(anthropic.batchCreateRequest(p.key, p.opts, customId));
    if (typeof json?.id !== 'string') throw new Error('Anthropic did not accept the half-price request. Nothing was queued.');
    s.batch = { id: json.id, customId, provider: 'anthropic', model: p.opts.model, text, ...(attachment ? { attachment } : {}), avoided: p.avoided, at: Date.now() };
    s.sharedWith = 'anthropic';
  } catch (e: any) {
    return { ok: false, error: e.message, code: e.code ?? 'http', state: publicState(s), draft: text };
  }
  await save(s);
  return { ok: true, state: publicState(s) };
}

const BATCH_FAILED: Record<string, string> = {
  errored: 'Anthropic could not complete the half-price request. It was not billed. Your message is back in the box.',
  expired: 'The half-price request expired after 24 hours without a reply. It was not billed. Your message is back in the box.',
  canceled: 'The half-price request was canceled and not billed. Your message is back in the box.',
  missing: 'The half-price reply could not be found. Your message is back in the box.',
};

/** Ask Anthropic whether the queued message is done; if so, add the reply to the thread and record its cost. */
const batchAccess = async (s: Stored): Promise<Reply | null> => {
  const config = providerById('anthropic');
  if (await granted(config.hostPermission)) return null;
  missingAccess = [...new Set([...missingAccess, config.hostPermission])];
  return { ok: false, code: 'no-access', error: `Frugalkey's access to ${config.name} is turned off, so the half-price reply can't be checked. Use Allow access at the top of the panel.`, state: publicState(s) };
};

async function checkBatch(s: Stored): Promise<Reply> {
  const b = s.batch;
  if (!b) return { ok: true, state: publicState(s) };
  const access = await batchAccess(s);
  if (access) return access;
  if (!s.sealed[b.provider]) { s.batch = null; await save(s); return { ok: false, error: BATCH_FAILED.missing!, state: publicState(s), draft: b.text }; }
  try {
    const key = await open(s.sealed[b.provider]!);
    const info = await call(anthropic.batchGetRequest(key, b.id));
    if (info?.processing_status !== 'ended') return { ok: true, state: publicState(s) };
    const out = batchOutcome(String(await call(anthropic.batchResultsRequest(key, b.id), undefined, true)), b.customId);
    if (out.kind === 'waiting') return { ok: true, state: publicState(s) };
    if (out.kind === 'failed') {
      s.batch = null; await save(s);
      return { ok: false, code: 'batch-failed', error: BATCH_FAILED[out.reason]!, state: publicState(s), draft: b.text };
    }
    const parsed = anthropic.parseChat(out.message);
    const u: Usage = { ...parsed.usage, tierDiscount: HALF };
    const asked: ChatMessage = { role: 'user', text: b.text, ...(b.attachment ? { attachment: b.attachment } : {}) };
    const r = settle(s, b.provider, u, [...s.thread, asked], b.avoided, false, priceFor(b.provider, b.model));
    const text = parsed.text || '(No text returned.)';
    s.thread = [...s.thread, asked, { role: 'assistant', text }];
    s.sharedWith = b.provider;
    s.revision++;
    s.batch = null;
    const suggestSplit = planOf(s).savingsOn && !s.holdSplit && shouldSplit(s.thread, DEFAULT_SPLIT);
    await save(s);
    return { ok: true, state: publicState(s), event: { text, tokens: r.tokens, cost: r.cost, split: false, suggestSplit, invite: false, halfPrice: true } };
  } catch {
    return { ok: false, code: 'http', error: 'Could not check the half-price reply. Frugalkey will try again.', state: publicState(s) };
  }
}

async function cancelBatch(s: Stored): Promise<Reply> {
  const b = s.batch;
  if (!b) return { ok: true, state: publicState(s) };
  const access = await batchAccess(s);
  if (access) return access;
  try {
    const key = await open(s.sealed[b.provider]!);
    // A reply that already arrived is billed either way, so keep it rather than throw it away.
    const info = await call(anthropic.batchGetRequest(key, b.id));
    if (info?.processing_status === 'ended') return checkBatch(s);
    const r = await call(anthropic.batchCancelRequest(key, b.id));
    if (r?.processing_status !== 'canceling' && r?.processing_status !== 'ended')
      throw new Error('Cancel not confirmed');
  } catch (e: any) {
    // Gone at Anthropic (deleted or past its 29 days): nothing left to bill or fetch.
    if (e?.status !== 404) {
      // Keep the batch: until Anthropic confirms, it may still run and bill, and its reply must not be lost.
      return { ok: false, code: 'http', error: 'Anthropic did not confirm the cancel, so the half-price request is still queued. Try Cancel again in a moment.', state: publicState(s) };
    }
  }
  s.batch = null;
  await save(s);
  return { ok: true, state: publicState(s), draft: b.text };
}

// ---------- Half price on the flex tier (0.6.0, Personal) ----------
// The provider can take minutes. The request is prepared and settled under the lock, but the wait
// happens outside it, so the panel, settings and other windows keep working meanwhile.

interface FlexStart { p: Prepared; asked: ChatMessage[]; revision: number; skill: SkillId | null }

const INFLIGHT_STALE_MS = FLEX_TIMEOUT_MS + 60_000;
const flexInflight = (s: Stored) => !!s.inflight && Date.now() - s.inflight.at < INFLIGHT_STALE_MS;

async function flexBegin(s: Stored, text: string, attachment: string | undefined, skill: SkillId | null): Promise<FlexStart | Reply> {
  if (!personal(s))
    return { ok: false, code: 'personal', error: 'Half price is a Personal feature. Your chat keeps working as usual.', state: publicState(s) };
  if (!s.active || !FLEX_PROVIDERS.includes(s.active))
    return { ok: false, code: 'flex-unavailable', error: 'Half price is not available for this provider.', state: publicState(s) };
  const denial = blocked(s);
  if (denial) return denial;
  // No automatic split here: its brief would bill at full price. The reply suggests a split instead.
  const asked: ChatMessage[] = [...s.thread, { role: 'user', text, ...(attachment ? { attachment } : {}) }];
  let p: Prepared;
  try { p = await prepare(s, asked, false, skill, MAX_OUT, 'flex'); }
  catch (e: any) { return { ok: false, error: e.message, code: e.code ?? 'http', state: publicState(s) }; }
  s.inflight = { at: Date.now(), revision: s.revision };
  await save(s);
  return { p, asked, revision: s.revision, skill };
}

async function flexFinish(s: Stored, f: FlexStart, result: { text: string; usage: Usage; servedTier?: string } | null, err: any, headers?: Headers): Promise<Reply> {
  s.inflight = null;
  if (!result) {
    await save(s);
    const e = flexFailure(err);
    return { ok: false, error: e.message, code: (e as any).code ?? 'http', state: publicState(s) };
  }
  const u: Usage = { ...result.usage };
  const served = servedTier(f.p.provider, result, headers);
  if (served === 'flex' && u.billed == null) u.tierDiscount = HALF;
  markCache(s, f.p.provider, f.p.opts.model, u);
  if (f.skill === 'interview' && f.asked.length === 1) s.usage = count(s.usage, onInterview);
  const r = settle(s, f.p.provider, u, f.asked, f.p.avoided, false, f.p.price);
  if (!result.text.trim()) {
    await save(s);
    return { ok: false, error: 'The provider returned no text. Check your usage before retrying.', state: publicState(s) };
  }
  // The thread was held while this ran; if it moved anyway (another window wiped it), keep the charge but not the reply.
  if (s.revision === f.revision) {
    s.thread = [...f.asked, { role: 'assistant', text: result.text }];
    s.sharedWith = f.p.provider;
    s.revision++;
  }
  const suggestSplit = planOf(s).savingsOn && !s.holdSplit && shouldSplit(s.thread, DEFAULT_SPLIT);
  await save(s);
  return { ok: true, state: publicState(s),
    event: { text: result.text, tokens: r.tokens, cost: r.cost, split: false, suggestSplit, invite: false, ...(served === 'flex' ? { halfPrice: true } : {}) } };
}

/** Run fn after every earlier request, and make later requests wait for it. */
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = pending.then(fn);
  pending = run.then(() => {}, () => {});
  return run;
}

async function flexSend(req: Extract<Request, { type: 'send' }>): Promise<Reply> {
  const start = await locked(async () => {
    const s = await load();
    await refreshAccess(s);
    const gate = gateRequest(s, req);
    if (gate) return gate;
    return flexBegin(s, req.text, req.attachment, req.skill === 'interview' ? 'interview' : null);
  });
  if ('ok' in start) return start;
  let result: { text: string; usage: Usage; servedTier?: string } | null = null, err: any = null;
  const meta: { headers?: Headers } = {};
  try {
    const a = ADAPTERS[start.p.provider];
    result = a.parseChat(await call(a.chatRequest(start.p.key, start.p.opts), FLEX_TIMEOUT_MS, false, meta));
  } catch (e) { err = e; }
  return locked(async () => flexFinish(await load(), start, result, err, meta.headers));
}

// ---------- Exact token counts (0.6.0, Claude) ----------

let lastCount: { sig: string; tokens: number } | null = null;

/**
 * The free count of what the next Claude request re-sends: system prompt plus history. The unsent draft never leaves the device.
 * Only history Anthropic has already received is counted (0.6.1). A chat just transferred from another provider waits for the
 * user's next send or split, as the panel promises; until then the panel shows its local estimate.
 */
async function countHistory(s: Stored): Promise<Reply> {
  if (s.active !== 'anthropic' || !s.thread.length || s.sharedWith !== 'anthropic') return { ok: true, state: publicState(s) };
  const k = s.keys.find(x => x.provider === s.active);
  const sig = [s.active, s.revision, k?.model, s.pack, s.short, planOf(s).savingsOn].join('|');
  if (lastCount?.sig === sig) return { ok: true, state: publicState(s), count: lastCount.tokens };
  try {
    // A one-character stand-in for the draft, so trimming treats history exactly as the next send will.
    const p = await prepare(s, [...s.thread, { role: 'user', text: '.' }]);
    const n = anthropic.parseCount(await call(anthropic.countRequest(p.key, p.opts)));
    if (n == null) return { ok: true, state: publicState(s) };
    lastCount = { sig, tokens: n };
    return { ok: true, state: publicState(s), count: n };
  } catch { return { ok: true, state: publicState(s) }; }
}

// ---------- Step plan (0.5.0, Personal) ----------

/** Estimated input for a request: the system prompt plus what trimming would send. */
function inputEstimate(s: Stored, messages: ChatMessage[]): number {
  const sent = planOf(s).savingsOn ? trimForSend(messages).messages : messages;
  return estimateTokens(systemPrompt(s.pack ?? 'general')) + sent.reduce((n, m) => n + messageTokens(m, true), 0);
}

function stepGate(s: Stored): Reply | null {
  if (!personal(s))
    return { ok: false, code: 'personal', error: 'Step plan is a Personal feature. Your chat keeps working as usual.', state: publicState(s) };
  const k = s.keys.find(x => x.provider === s.active);
  if (!s.active || !k || !priceFor(s.active, k.model)?.verified)
    return { ok: false, error: 'Step plan needs a model with a verified price, so each step can be held to its budget. Choose one in Settings.', state: publicState(s) };
  return blocked(s);
}

async function stepPlan(s: Stored, goal: string, budget: number): Promise<Reply> {
  const text = goal.trim();
  if (!text) return { ok: false, error: 'Describe what you want done first.', state: publicState(s) };
  if (!validBudget(budget)) return { ok: false, error: 'Enter a step budget between $0.01 and $10.', state: publicState(s) };
  const gate = stepGate(s);
  if (gate) return gate;
  const k = s.keys.find(x => x.provider === s.active)!;
  const price = priceFor(s.active!, k.model);
  const request: ChatMessage[] = [...s.thread, { role: 'user', text: `${text}\n\n${PLAN_INSTRUCTION}` }];
  const limit = fitOutput(price, inputEstimate(s, request), budget, PLAN_OUTPUT);
  if (limit == null)
    return { ok: false, code: 'step-budget', error: `Planning this would cost more than $${budget.toFixed(2)} with the conversation so far. Raise the step budget or start a new thread.`, state: publicState(s) };
  let r;
  try { r = await chat(s, request, true, null, limit); }
  catch (e: any) { return { ok: false, error: e.message, code: e.code ?? 'http', state: publicState(s) }; }
  const steps = parsePlan(r.text);
  // The planning call is billed either way, so it stays visible in the thread.
  s.thread = [...s.thread, { role: 'user', text }, { role: 'assistant', text: steps
    ? 'Step plan:\n' + steps.map((x, i) => `${i + 1}. ${x.title}`).join('\n')
    : r.text || 'No plan was returned.' }];
  s.revision++;
  s.steps = steps ? { goal: text, budget, planCost: r.cost, stopped: null, steps: steps.map(x => ({ ...x, status: 'pending' as const, cost: null })) } : null;
  await save(s);
  if (!steps) return { ok: false, error: 'The model did not return a plan Frugalkey could read. Try again, or send the request as a normal message.', state: publicState(s) };
  return { ok: true, state: publicState(s), event: { text: s.thread.at(-1)!.text, tokens: r.tokens, cost: r.cost, split: false, suggestSplit: false, invite: false } };
}

async function stepNext(s: Stored): Promise<Reply> {
  const run = s.steps;
  const i = nextStep(run);
  if (!run || i < 0) return { ok: false, error: 'There is no step left to run.', state: publicState(s) };
  const gate = stepGate(s);
  if (gate) { s.steps = { ...run, stopped: 'cap' }; await save(s); return gate; }
  const step = run.steps[i]!;
  const k = s.keys.find(x => x.provider === s.active)!;
  const price = priceFor(s.active!, k.model);
  const pending: ChatMessage[] = [...s.thread, { role: 'user', text: stepMessage(step, i, run.steps.length) }];
  const limit = fitOutput(price, inputEstimate(s, pending), run.budget);
  if (limit == null) {
    s.steps = { ...run, stopped: 'budget' };
    await save(s);
    return { ok: false, code: 'step-budget', error: `Step ${i + 1} can't fit in $${run.budget.toFixed(2)} with the conversation so far. Raise the step budget, split the thread, or stop.`, state: publicState(s) };
  }
  let r;
  try { r = await chat(s, pending, false, null, limit); }
  catch (e: any) {
    s.steps = { ...run, stopped: 'error' };
    await save(s);
    return { ok: false, error: e.message, code: e.code ?? 'http', state: publicState(s) };
  }
  const over = r.cost != null && r.cost > run.budget + 1e-9;
  s.thread = [...pending, { role: 'assistant', text: r.text || '(No text returned.)' }];
  s.revision++;
  const steps = run.steps.map((x, j) => j === i ? { ...x, status: over ? 'over' as const : 'done' as const, cost: r.cost, outputLimit: limit } : x);
  s.steps = { ...run, steps, stopped: over ? 'over' : null };
  await save(s);
  return { ok: true, state: publicState(s), event: { text: r.text, tokens: r.tokens, cost: r.cost, split: false, suggestSplit: false, invite: false,
    step: { index: i, total: run.steps.length, budget: run.budget, over } } };
}

async function handle(req: Request): Promise<Reply> {
  const s = await load();
  await refreshAccess(s);
  let r: Reply;
  if (req.type === 'useProvider' || req.type === 'addKey' || req.type === 'restoreLocal') {
    r = await handleInner(s, req);
    await refreshAccess(s);
    r = r.state ? { ...r, state: publicState(s) } as Reply : r;
  } else r = await handleInner(s, req);
  // Weekly opt-in totals, from every request, not only settings changes. Reads the saved state, after this request.
  if (req.type !== 'wipe') maybeReportLater();
  return r;
}

/** Checks every thread-changing request passes before anything runs. Null when the request may go ahead. */
function gateRequest(s: Stored, req: Request): Reply | null {
  if (['send','sendLater','split','startOver','stepPlan','stepNext','restoreHistory','newThread','refreshModels','setEffort','setModel','useProvider','setTransfer','restoreLocal','keepCopy','addKey'].includes(req.type)
      && (!('revision' in req) || req.revision !== s.revision))
    return { ok: false, code: 'provider-changed', error: 'The conversation changed in another window. Check the current provider and chat, then try again.', state: publicState(s) };
  if (['send','sendLater','split','startOver','stepPlan','stepNext','restoreHistory'].includes(req.type) && (req as { provider?: ProviderId | null }).provider !== s.active)
    return { ok: false, code: 'provider-changed', error: 'The active provider changed. Check the provider before retrying.', state: publicState(s) };
  // A queued half-price reply belongs at the end of this thread, so nothing may change the thread until it lands.
  // Replacing the Claude key would also strand the queued request, which only that key can fetch or cancel.
  if (s.batch && (['send','sendLater','split','startOver','stepPlan','stepNext','restoreHistory','newThread','useProvider','restoreLocal','keepCopy','setModel'].includes(req.type)
      || (req.type === 'addKey' && (req.provider ?? (detectProvider(req.key.trim()) as { provider?: ProviderId }).provider) === s.batch.provider)))
    return { ok: false, code: 'batch-pending', error: 'A half-price reply is on its way. Wait for it, or cancel it to keep chatting.', state: publicState(s) };
  if (flexInflight(s) && ['send','sendLater','split','startOver','stepPlan','stepNext','restoreHistory','newThread','useProvider','restoreLocal','keepCopy','setModel','addKey','wipe'].includes(req.type))
    return { ok: false, code: 'batch-pending', error: 'A half-price reply is on its way. It can take a few minutes; Frugalkey stops waiting after 4.5.', state: publicState(s) };
  return null;
}

async function handleInner(s: Stored, req: Request): Promise<Reply> {
  const gate = gateRequest(s, req);
  if (gate) return gate;
  switch (req.type) {
    case 'state': await refreshLicense(s); await refreshOffers(s); return { ok: true, state: publicState(s) };
    case 'refreshPlan': await refreshLicense(s, true); await refreshOffers(s, true); await save(s); return { ok: true, state: publicState(s) };
    case 'upgrade':
    case 'restore': {
      try {
        if (req.type === 'restore') await extpay.openLoginPage();
        else {
          s.usage = onUpgradeClick(s.usage, req.source);
          await save(s);
          if (req.plan && !await refreshLicense(s, true))
            return {ok:false, error:'Cannot verify your plan. Check your connection before purchasing.', state:publicState(s)};
          // A second window may have just paid. Never start a new checkout for an existing subscription.
          if (s.license.paid || s.license.status === 'past_due' || s.license.status === 'active')
            await extpay.openPaymentPage();
          else if (req.plan === 'personal-monthly' || req.plan === 'personal-yearly')
            await extpay.openPaymentPage(req.plan);
          else if (req.plan === FOUNDER_PLAN) {
            // Only while ExtensionPay still lists it: the owner archives the plan after the 100th sale.
            await refreshOffers(s, true);
            if (!s.offers.founder) { await save(s); return {ok:false, error:'The founder license is no longer available. Personal monthly and yearly plans are still open.', state:publicState(s)}; }
            await extpay.openPaymentPage(FOUNDER_PLAN);
          }
          else return {ok:false, error:'Check your plan or restore your purchase first.', state:publicState(s)};
        }
        return {ok:true, state:publicState(s)};
      } catch {
        return {ok:false, error:'Could not open billing. Check your connection and try again.', state:publicState(s)};
      }
    }
    case 'addKey': return addKey(s, req.key, req.provider);
    case 'useProvider':
      if (!s.keys.some(k => k.provider === req.provider) || !s.sealed[req.provider])
        return {ok:false, error:'Connect this provider first.', state:publicState(s)};
      if (s.transfer === 'manual' && s.thread.length && req.provider !== s.active &&
          req.choice !== 'carry' && req.choice !== 'local')
        return {ok:false, error:'Choose whether to transfer this chat.', state:publicState(s)};
      if (req.provider !== s.active) s.cache = null;
      activate(s, req.provider, req.choice);
      s.steps = null; s.holdSplit = false;
      break;
    case 'keepCopy':
      if (s.active && s.carriedFrom) {
        delete s.inactive[s.active];
        s.carriedFrom = null;
        s.revision++;
      }
      break;
    case 'restoreLocal': restoreLocal(s); s.steps = null; s.holdSplit = false; s.cache = null; break;
    case 'setTransfer':
      if (!validMode(req.mode)) return {ok:false, error:'Unknown transfer mode.', state:publicState(s)};
      if (req.mode === 'separate') restoreLocal(s);
      s.transfer = req.mode;
      s.revision++;
      break;
    case 'refreshModels': {
      const id=s.active;
      const k=s.keys.find(x=>x.provider===id);
      if (!id || !k || !s.sealed[id]) return {ok:false,error:'Connect a provider first.'};
      const config=providerById(id);
      if (!(await granted(config.hostPermission, !config.optional)))
        return {ok:false,code:'no-access',error:noAccess(config.name).message,state:publicState(s)};
      const adapter=ADAPTERS[id];
      try {
        const key=await open(s.sealed[id]!);
        const models=[...new Set(adapter.parseModels(await call(adapter.verifyRequest(key))))].filter(x=>x && x!=='undefined');
        if (!models.length) throw new Error();
        // Never silently move a chat to another model on catalog changes.
        s.keys=s.keys.map(x=>x===k ? {...k,models,unavailable:!models.includes(k.model)} : x);
        s.revision++;
      } catch {
        return {ok:false,error:'Could not refresh models. Your previous list is unchanged.',state:publicState(s)};
      }
      break;
    }
    case 'setEffort': {
      const k = s.keys.find(x => x.provider === s.active);
      if (!k || req.model !== k.model || !k.models?.includes(k.model) ||
          (req.effort !== 'default' && !levels(k.provider,k.model).includes(req.effort)))
        return {ok:false,error:'Check the active model and effort level.',state:publicState(s)};
      const efforts = {...k.efforts};
      if (req.effort === 'default') delete efforts[k.model];
      else efforts[k.model] = req.effort;
      s.keys = s.keys.map(x => x===k ? {...k,efforts} : x);
      s.revision++;
      break;
    }
    case 'setModel':
      if (!s.keys.find(k => k.provider === s.active)?.models.includes(req.model))
        return { ok:false, error:'Select an available model.', state:publicState(s) };
      s.revision++; s.keys = s.keys.map(k => (k.provider === s.active ? { ...k, model: req.model, unavailable:false } : k)); break;
    case 'setPack': if (s.pack !== req.pack) s.cache = null; s.pack = req.pack; break;
    case 'setAuto': s.auto = req.auto; break;
    case 'setCap': s.cap = req.cap; break;
    case 'newThread':
      if (s.carriedFrom) restoreLocal(s);
      else { s.thread = []; s.briefAvoided = 0; s.revision++; }
      s.missedSplitPrimed = false; s.steps = null; s.holdSplit = false; s.cache = null;
      break;
    case 'startOver': {
      const denial = blocked(s);
      if (denial) return denial;
      if (!s.thread.length) return { ok: false, error: 'There is nothing to start over from yet.', state: publicState(s) };
      if (!planOf(s).savingsOn) return { ok: false, code: 'free-limit', error: 'Start over is paused for the rest of the month on the Free plan. New chat still works.', state: publicState(s) };
      await split(s, true); s.steps = null; break;
    }
    case 'nudgeShown':
      if (!isSurface(req.surface)) return { ok: false, error: 'Unknown surface.', state: publicState(s) };
      s.nudges = { ...s.nudges, lastShownAt: Date.now() };
      s.usage = count(s.usage, onShown(req.surface));
      break;
    case 'nudgeDismissed': s.nudges = { ...s.nudges, dismissedAt: Date.now() }; break;
    case 'trialSummaryShown':
      if (req.day !== 10 && req.day !== 13) return { ok: false, error: 'Unknown day.', state: publicState(s) };
      s.nudges = { ...s.nudges, trialShown: [...new Set([...s.nudges.trialShown, req.day])] };
      break;
    case 'setUsageOptIn': s.usage = setOptIn(s.usage, req.on === true); break;
    case 'reviewOpened': s.review = { ...s.review, offered: true }; break;
    case 'split': {
      const denial = blocked(s);
      if (denial) return denial;
      if (!planOf(s).savingsOn) return { ok: false, code: 'free-limit', error: 'Thread splitting is paused for the rest of the month on the Free plan.', state: publicState(s) };
      await split(s); break;
    }
    case 'send':
      // Half price runs through flexSend, outside the lock. Never quietly send it at full price here.
      if (req.tier === 'flex') return { ok: false, code: 'flex-busy', error: 'Half price could not start. Nothing was sent; try again.', state: publicState(s) };
      return send(s, req.text, req.attachment, req.skill === 'interview' ? 'interview' : null);
    case 'sendLater': return sendLater(s, req.text, req.attachment);
    case 'checkBatch': return checkBatch(s);
    case 'cancelBatch': return cancelBatch(s);
    case 'countHistory': return countHistory(s);
    case 'setShort': if (s.short !== (req.on === true)) s.cache = null; s.short = req.on === true; break;
    case 'setLongCache': s.longCache = req.on === true; break; // the warm entry keeps its own lifetime
    case 'stepPlan': return stepPlan(s, req.goal, req.budget);
    case 'stepNext': return stepNext(s);
    case 'stepBudget':
      if (!s.steps || !validBudget(req.budget)) return { ok: false, error: 'Enter a step budget between $0.01 and $10.', state: publicState(s) };
      s.steps = { ...s.steps, budget: req.budget, stopped: null };
      break;
    case 'stepCancel': s.steps = null; break;
    case 'restoreHistory': {
      const a = s.carriedFrom ? null : restorable(s.archives, s.active, s.thread);
      if (!a) return { ok: false, error: 'The full history for this thread is no longer on this device.', state: publicState(s) };
      s.thread = restore(a, s.thread);
      s.archives = s.archives.filter(x => x !== a);
      s.briefAvoided = 0; s.missedSplitPrimed = false; s.holdSplit = true; s.steps = null; s.cache = null;
      s.revision++;
      break;
    }
    case 'wipe': {
      // A queued half-price request would otherwise still run and bill; cancel it while the key still exists.
      if (s.batch && s.sealed[s.batch.provider]) {
        try { await call(anthropic.batchCancelRequest(await open(s.sealed[s.batch.provider]!), s.batch.id)); } catch { /* best effort */ }
      }
      // Only Frugalkey's own data. ExtensionPay's license record stays, so a paid plan survives a reset.
      // The vault goes first: if another window blocks it, nothing is erased and the trial, nudges and keys stay intact.
      try { await wipeVault(); }
      catch (e: any) { return { ok: false, error: e?.message ?? 'Could not clear keys. Close other Frugalkey windows, then try again.', state: publicState(s) }; }
      // Keep the nudge memory so a reset can't re-trigger messages already seen or dismissed. Usage totals restart opted out.
      // Overwrite rather than remove, so there is never a moment with no record (which would restart the trial).
      const fresh: Stored = { ...DEFAULTS, revision: s.revision + 1, review: { cacheNet: 0, offered: s.review.offered }, firstRun: s.firstRun, license: s.license, nudges: s.nudges };
      await save(fresh);
      return { ok: true, state: publicState(fresh) };
    }
  }
  await save(s);
  return { ok: true, state: publicState(s) };
}

/** Queued behind the current request so it reads what that request saved. */
function maybeReportLater() {
  if (!USAGE_ENDPOINT) return;
  setTimeout(() => { pending = pending.then(async () => { await maybeReport(await load()); }).catch(() => {}); }, 0);
}

function browserOf(id: string): UsageReport['browser'] {
  if (id === 'extension@frugalkey.com') return 'firefox';
  if (id === 'blhlipekfddbigjlijkdbmdejgcaennk') return 'edge';
  if (id === 'liedjfldgldecblejjbeidieolfljkhb') return 'chrome';
  return 'other';
}

/** Weekly opt-in totals. Does nothing while USAGE_ENDPOINT is null. Counts only; see src/core/usage.ts. */
async function maybeReport(s: Stored): Promise<void> {
  if (!USAGE_ENDPOINT || !s.usage.optIn) return;
  // Firefox: the user can withdraw the data collection permission in about:addons at any time.
  if ((api.runtime.getManifest() as any).browser_specific_settings?.gecko) {
    let allowed = false;
    try { allowed = await api.permissions.contains({ data_collection: ['technicalAndInteraction'] } as any); } catch { /* older API */ }
    if (!allowed) {
      pending = pending.then(async () => { const now = await load(); now.usage = setOptIn(now.usage, false); await save(now); });
      return;
    }
  }
  const report = dueReport(s.usage, { version: api.runtime.getManifest().version, browser: browserOf(api.runtime.id), tier: planOf(s).tier });
  if (!report || !USAGE_ENDPOINT) return;
  try {
    const res = await fetch(USAGE_ENDPOINT, { method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) });
    if (!res.ok) return;
    // Queue behind any request in flight so a send's counters aren't overwritten.
    pending = pending.then(async () => { const now = await load(); now.usage = afterReport(now.usage); await save(now); });
  } catch { /* try again next week */ }
}

// Serialize read-modify-write across windows. A concurrent send or license
// refresh must never roll back an earlier charge, a wipe, or the invitation flag.
let pending = Promise.resolve();
api.runtime.onMessage.addListener((req: Request, _sender, respond) => {
  if (!req || typeof req.type !== 'string') return false; // ExtensionPay messages
  const reply = req.type === 'send' && (req as any).tier === 'flex' ? flexSend(req as Extract<Request, { type: 'send' }>) : locked(() => handle(req));
  reply.then(respond, (e: any) => respond({ ok: false, code: e.code ?? 'http', error: e.message ?? String(e) } satisfies Reply));
  return true;
});

// Uninstall survey: a plain page on frugalkey.com. No query string, so nothing about the user is sent.
try { (api.runtime as any).setUninstallURL?.('https://frugalkey.com/uninstall/')?.catch?.(() => {}); } catch { /* not supported */ }

// Chrome and Edge: toolbar click opens the side panel.
(api as any).sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
// Firefox has no side panel API: the toolbar button toggles the sidebar instead (a click counts as the user action it needs).
if ((globalThis as any).browser?.sidebarAction && !(api as any).sidePanel) {
  api.action?.onClicked.addListener(() => { (globalThis as any).browser.sidebarAction.toggle().catch(() => {}); });
}
