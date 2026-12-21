/**
 * Opt-in anonymous usage totals (0.4.0).
 *
 * Off by default. When the user turns it on, the extension keeps a few counters
 * and, about once a week, sends them as one small report. A report holds counts
 * and rounded dollar totals only: never an API key, prompt, reply, model output,
 * page content, account ID, ExtensionPay ID or any stable install identifier.
 *
 * Reports go to collector/worker.js, which stores the counts with the UTC date only
 * (no IP address, user agent or identifier). Firefox also needs the optional
 * technicalAndInteraction data collection permission, asked for when the user opts in.
 */
import { isSurface, type Surface } from './conversion';
import type { Tier } from './plan';
import type { ProviderId } from './types';

/** Null until the collector (collector/) is deployed; then 'https://frugalkey.com/api/usage'. While null the Settings switch is hidden and nothing is sent. */
export const USAGE_ENDPOINT: string | null = null;
export const REPORT_EVERY_MS = 7 * 86_400_000;

type Counts<K extends string> = Partial<Record<K, number>>;

export interface UsageTotals {
  optIn: boolean;
  /** Epoch ms the current reporting window started. */
  since: number | null;
  sends: number;
  splits: number;
  startOvers: number;
  interviews: number;
  providers: Counts<ProviderId>;
  measuredSaved: number;
  estimatedSaved: number;
  shown: Counts<Surface>;
  clicked: Counts<Surface>;
  upgrades: Counts<Surface | 'unknown'>;
  /** Surface of the last Upgrade click, credited if the plan turns paid. Kept on the device. */
  pendingSource: Surface | null;
}

export const emptyUsage = (optIn = false): UsageTotals => ({
  optIn, since: null, sends: 0, splits: 0, startOvers: 0, interviews: 0, providers: {},
  measuredSaved: 0, estimatedSaved: 0, shown: {}, clicked: {}, upgrades: {}, pendingSource: null,
});

const bump = <K extends string>(c: Counts<K>, k: K, by = 1): Counts<K> => ({ ...c, [k]: (c[k] ?? 0) + by });

/** Every counter change goes through here; nothing is counted unless the user opted in. */
export function count(u: UsageTotals, change: (u: UsageTotals) => UsageTotals, now = Date.now()): UsageTotals {
  if (!u.optIn) return u;
  return { ...change(u), since: u.since ?? now };
}

export const onSend = (provider: ProviderId, measured: number, estimated: number) => (u: UsageTotals): UsageTotals =>
  ({ ...u, sends: u.sends + 1, providers: bump(u.providers, provider),
    measuredSaved: u.measuredSaved + measured, estimatedSaved: u.estimatedSaved + Math.max(0, estimated) });
export const onSplit = (u: UsageTotals): UsageTotals => ({ ...u, splits: u.splits + 1 });
export const onStartOver = (u: UsageTotals): UsageTotals => ({ ...u, startOvers: u.startOvers + 1 });
export const onInterview = (u: UsageTotals): UsageTotals => ({ ...u, interviews: u.interviews + 1 });
export const onShown = (s: Surface) => (u: UsageTotals): UsageTotals => ({ ...u, shown: bump(u.shown, s) });

/** Remember where an Upgrade click came from even when opted out, so turning totals on later can't misattribute. */
export function onUpgradeClick(u: UsageTotals, source: unknown): UsageTotals {
  const s = isSurface(source) ? source : null;
  return { ...u, pendingSource: s, clicked: u.optIn && s ? bump(u.clicked, s) : u.clicked };
}

/** Call when the license turns from unpaid to paid. */
export function onUpgraded(u: UsageTotals): UsageTotals {
  const next = { ...u, pendingSource: null };
  return u.optIn ? { ...next, upgrades: bump(u.upgrades, u.pendingSource ?? 'unknown') } : next;
}

export function setOptIn(u: UsageTotals, on: boolean): UsageTotals {
  // Turning it off drops everything counted so far.
  return on ? { ...u, optIn: true } : { ...emptyUsage(false), pendingSource: u.pendingSource };
}

export interface UsageReport {
  v: 1;
  version: string;
  browser: 'chrome' | 'edge' | 'firefox' | 'other';
  tier: Tier;
  /** Whole days the report covers. */
  days: number;
  sends: number;
  splits: number;
  startOvers: number;
  interviews: number;
  providers: Counts<ProviderId>;
  /** Rounded to the nearest $0.10. */
  measuredSaved: number;
  estimatedSaved: number;
  shown: Counts<Surface>;
  clicked: Counts<Surface>;
  upgrades: Counts<Surface | 'unknown'>;
}

const dimes = (x: number) => Math.round(Math.max(0, x) * 10) / 10;

/** The report to send now, or null if opted out, no endpoint, nothing counted or not a week yet. */
export function dueReport(u: UsageTotals, meta: { version: string; browser: UsageReport['browser']; tier: Tier },
  now = Date.now(), endpoint = USAGE_ENDPOINT): UsageReport | null {
  if (!u.optIn || !endpoint || u.since == null || now - u.since < REPORT_EVERY_MS) return null;
  return {
    v: 1, ...meta, days: Math.round((now - u.since) / 86_400_000),
    sends: u.sends, splits: u.splits, startOvers: u.startOvers, interviews: u.interviews, providers: u.providers,
    measuredSaved: dimes(u.measuredSaved), estimatedSaved: dimes(u.estimatedSaved),
    shown: u.shown, clicked: u.clicked, upgrades: u.upgrades,
  };
}

/** After a report is accepted, start a fresh window. */
export const afterReport = (u: UsageTotals): UsageTotals => ({ ...emptyUsage(true), pendingSource: u.pendingSource });
