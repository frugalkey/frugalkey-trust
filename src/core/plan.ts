/**
 * Plan rules (reverse trial):
 * - Trial: every feature for 14 days from first run. No email, no card.
 * - Free: after the trial, every saving feature until tracked API spend passes
 *   $20 in the calendar month. Past that, auto-splitting and attachment trimming
 *   pause until the month rolls over. Prompt caching and the spend limit always
 *   stay on: switching them off would only raise the user's own provider bill.
 * - Personal (paid): no limit.
 */
export const TRIAL_DAYS = 14;
export const FREE_MONTHLY_SPEND = 20;
const DAY = 86_400_000;

export type Tier = 'trial' | 'free' | 'paid';

export interface Plan {
  tier: Tier;
  /** Whole days left in the trial, counting today; 0 outside the trial. */
  trialDaysLeft: number;
  /** Auto-split and trimming are on. */
  savingsOn: boolean;
  freeLimit: number;
  monthSpent: number;
}

export interface PlanInput {
  paid: boolean;
  /** Epoch ms of first run (the earlier of our own record and ExtensionPay's). */
  startedAt: number;
  monthSpent: number;
  now?: number;
}

export function planFor({ paid, startedAt, monthSpent, now = Date.now() }: PlanInput): Plan {
  const base = { freeLimit: FREE_MONTHLY_SPEND, monthSpent };
  if (paid) return { ...base, tier: 'paid', trialDaysLeft: 0, savingsOn: true };
  const left = Math.ceil((startedAt + TRIAL_DAYS * DAY - now) / DAY);
  if (left > 0) return { ...base, tier: 'trial', trialDaysLeft: Math.min(left, TRIAL_DAYS), savingsOn: true };
  return { ...base, tier: 'free', trialDaysLeft: 0, savingsOn: monthSpent < FREE_MONTHLY_SPEND };
}

/** How long a cached license check is trusted before asking ExtensionPay again. */
export const LICENSE_TTL = 6 * 3_600_000;
