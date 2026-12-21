/**
 * What the panel may show about the paid plan (0.4.0).
 *
 * Rules (from the development plan, "Showing what Personal adds"):
 * - Paid features stay visible to everyone; a Personal tag, a chip tap or the
 *   Settings comparison are not upgrade messages and are never throttled.
 * - Unprompted upgrade messages: at most one a day, never while a reply
 *   streams, never on the trial-end screen, and a dismissal holds for 7 days.
 * - Chat never stops because of the plan.
 * - Upgrade messages quote only measured savings as fact; estimates are "about".
 */
import { FREE_MONTHLY_SPEND, TRIAL_DAYS, type Plan } from './plan';
import { monthKey } from './spendcap';
import type { SavedBreakdown } from './savings';

const DAY = 86_400_000;
/** Average days in a month, for turning a pace into a monthly figure. */
export const MONTH_DAYS = 30.44;
/** Personal's monthly price. Offers are made only when Personal would plausibly return at least this. */
export const PERSONAL_MONTHLY = 6;
export const TRIAL_SUMMARY_DAYS = [10, 13] as const;
export const DISMISS_DAYS = 7;

export type Surface = 'meter-missed' | 'plan-bar' | 'trial-summary' | 'chip' | 'settings-plan' | 'interview' | 'start-over';
export const SURFACES: Surface[] = ['meter-missed', 'plan-bar', 'trial-summary', 'chip', 'settings-plan', 'interview', 'start-over'];
export const isSurface = (x: unknown): x is Surface => SURFACES.includes(x as Surface);

// ---------- Plan bar ----------

export interface CapProgress {
  spent: number;
  limit: number;
  /** 0 to 1, for the filling bar. */
  fraction: number;
  reached: boolean;
  /** Local date (YYYY-MM-DD) the cap is likely to be reached at this month's pace; null if not this month or already reached. */
  projectedDate: string | null;
}

const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** "$14 of $20 free this month" and the date the cap is likely to be reached at the current pace. */
export function capProgress(monthSpent: number, now = new Date(), limit = FREE_MONTHLY_SPEND): CapProgress {
  const spent = Math.max(0, monthSpent);
  const reached = spent >= limit;
  const base = { spent, limit, fraction: Math.min(1, spent / limit), reached };
  if (reached || spent <= 0) return { ...base, projectedDate: null };
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  // At least one day of data, so a first-morning spend doesn't project a wild date.
  const elapsed = Math.max(DAY, +now - +start);
  const at = +start + (limit / spent) * elapsed;
  return { ...base, projectedDate: at < +next ? localDate(new Date(at)) : null };
}

// ---------- Missed savings (Free, past the cap) ----------

export interface Missed { month: string; dollars: number }

/** Add an estimated missed saving, resetting when the month changes. */
export function addMissed(m: Missed | null, dollars: number, now = new Date()): Missed {
  const month = monthKey(now);
  const prev = m && m.month === month ? m.dollars : 0;
  return { month, dollars: prev + Math.max(0, dollars) };
}

export function missedThisMonth(m: Missed | null, now = new Date()): number {
  return m && m.month === monthKey(now) ? m.dollars : 0;
}

/** Roughly what a Carry-Over Brief costs to carry: under 200 words. */
export const BRIEF_TOKENS = 300;

// ---------- Trial summary ----------

export interface TrialSummary {
  /** Which card this is: day 10 or day 13. */
  day: (typeof TRIAL_SUMMARY_DAYS)[number];
  measured: number;
  estimated: number;
  /** Projected monthly spend with every saving on. */
  monthlySpend: number;
  /**
   * What Personal would likely add each month over Free: the trimming and
   * splitting saving on spend past the Free cap. Caching stays on in Free, so it
   * never counts here.
   */
  personalAdds: number;
  /** Offer Personal (true) or say Free is likely enough (false). */
  offer: boolean;
}

/** Which summary card is due, if any. A user who first opens on day 13 sees only the day 13 card. */
export function trialSummaryDay(plan: Plan, shown: number[]): TrialSummary['day'] | null {
  if (plan.tier !== 'trial') return null;
  const day = TRIAL_DAYS - plan.trialDaysLeft + 1;
  const due = [...TRIAL_SUMMARY_DAYS].reverse().find(d => day >= d);
  if (!due || shown.includes(due) || (due === 10 && shown.includes(13))) return null;
  return due;
}

/**
 * The trial's measured and estimated savings, and whether Personal is worth offering.
 * Under Free, trimming and splitting run until spend reaches the cap, so Personal only
 * adds the share of the estimated saving that falls after the cap is reached.
 */
export function trialSummary(day: TrialSummary['day'], saved: SavedBreakdown, actualSpend: number,
  trialStart: number, now = Date.now(), limit = FREE_MONTHLY_SPEND): TrialSummary {
  const days = Math.max(1, (now - trialStart) / DAY);
  const perMonth = (x: number) => (x / days) * MONTH_DAYS;
  const monthlySpend = perMonth(Math.max(0, actualSpend));
  const monthlyEstimated = perMonth(saved.estimated);
  const afterCap = monthlySpend > limit ? 1 - limit / monthlySpend : 0;
  const personalAdds = monthlyEstimated * afterCap;
  return { day, measured: saved.measured, estimated: saved.estimated, monthlySpend, personalAdds, offer: personalAdds >= PERSONAL_MONTHLY };
}

// ---------- Upgrade-message throttle ----------

export interface NudgeState {
  /** Epoch ms of the last unprompted upgrade message. */
  lastShownAt: number | null;
  /** Epoch ms of the last dismissal. */
  dismissedAt: number | null;
  /** Trial summary cards already shown (10, 13). */
  trialShown: number[];
}

export const emptyNudges = (): NudgeState => ({ lastShownAt: null, dismissedAt: null, trialShown: [] });

export interface NudgeContext {
  streaming: boolean;
  /** The trial-end screen is open. */
  trialEndScreen: boolean;
}

/** Whether an unprompted upgrade message may show now. Paid users never see one. */
export function nudgeAllowed(plan: Plan, n: NudgeState, ctx: NudgeContext, now = Date.now()): boolean {
  if (plan.tier === 'paid' || ctx.streaming || ctx.trialEndScreen) return false;
  // A clock set back before a dismissal or a shown message keeps things quiet rather than nagging early.
  if (n.dismissedAt != null && now - n.dismissedAt < DISMISS_DAYS * DAY) return false;
  if (n.lastShownAt != null && (now < n.lastShownAt || localDate(new Date(n.lastShownAt)) === localDate(new Date(now)))) return false;
  return true;
}

/**
 * The background can't see whether a reply is streaming or which screen is open,
 * so it reports only the stored part; the panel adds its own context.
 */
export function nudgeQuiet(plan: Plan, n: NudgeState, now = Date.now()): boolean {
  return !nudgeAllowed(plan, n, { streaming: false, trialEndScreen: false }, now);
}
