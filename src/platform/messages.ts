import type { SwitchChoice, TransferMode } from '../core/transfer';
import type { Plan } from '../core/plan';
import type { PackId } from '../core/rules';
import type { Ledger, SavedBreakdown } from '../core/savings';
import type { CapProgress, Surface, TrialSummary } from '../core/conversion';
import type { SkillId } from '../core/rules';
import type { SpendCap, SpendState } from '../core/spendcap';
import type { ChatMessage, ProviderId } from '../core/types';

export interface KeyInfo { provider: ProviderId; masked: string; unavailable?: boolean; efforts?: Record<string, import('../core/effort').Effort>; models: string[]; model: string }

export interface PublicState {
  keys: KeyInfo[];
  active: ProviderId | null;
  transfer: TransferMode;
  carriedFrom: ProviderId | null;
  revision: number;
  pack: PackId | null;
  auto: boolean;
  cap: SpendCap;
  spend: SpendState;
  ledger: Ledger;
  thread: ChatMessage[];
  splits: number;
  priced: boolean;
  plan: Plan;
  billing: { status?: 'active' | 'past_due' | 'canceled'; cancelAt?: number; stale?: boolean; lifetime?: boolean };
  /** 0.4.0: measured (caching) and estimated (trimming, splitting) savings. */
  saved: SavedBreakdown;
  /** Free and trial only: "$14 of $20 free this month" and the projected cap date. */
  capProgress: CapProgress | null;
  /** Free past the cap: estimated savings paused this month. Always shown as "about". */
  missed: number;
  /** The active model's price check date; stale after 30 days. */
  priceCheck: { checked: string; ageDays: number; stale: boolean } | null;
  /** Trial day 10 or 13 card, when due. */
  trialSummary: TrialSummary | null;
  /** True when stored rules (one a day, 7-day dismissal, paid) forbid an unprompted upgrade message. The panel also checks streaming and the trial-end screen. */
  nudgeQuiet: boolean;
  usageOptIn: boolean;
  /** 0.5.0 */
  steps: import('../core/steps').StepRun | null;
  /** The full history this thread was split from, if it can be brought back. */
  restorable: { tokens: number; messages: number } | null;
  holdSplit: boolean;
  week: { week: string; saved: SavedBreakdown };
  /** The founder licence while ExtensionPay lists it, for unpaid users only. */
  founder: import('../core/offers').Offer | null;
  /** Site access this browser has switched off (origins), which requests need. */
  missingAccess: string[];
}

export type Request =
  | { type: 'state' }
  | { type: 'reviewOpened' }
  | { type: 'addKey'; revision: number; key: string; provider?: ProviderId }
  | { type: 'useProvider'; provider: ProviderId; choice?: SwitchChoice; revision: number }
  | { type: 'keepCopy'; revision: number }
  | { type: 'restoreLocal'; revision: number }
  | { type: 'setTransfer'; mode: TransferMode; revision: number }
  | { type:'refreshModels'; revision:number }
  | { type:'setEffort'; revision:number; model:string; effort:import('../core/effort').Effort | 'default' }
  | { type: 'setModel'; revision: number; model: string }
  | { type: 'setPack'; pack: PackId }
  | { type: 'setAuto'; auto: boolean }
  | { type: 'setCap'; cap: SpendCap }
  | { type: 'send'; revision: number; provider: ProviderId | null; text: string; attachment?: string; skill?: SkillId }
  | { type: 'split'; revision: number; provider: ProviderId | null }
  | { type: 'startOver'; revision: number; provider: ProviderId | null }
  | { type: 'nudgeShown'; surface: Surface }
  | { type: 'nudgeDismissed' }
  | { type: 'trialSummaryShown'; day: 10 | 13 }
  | { type: 'setUsageOptIn'; on: boolean }
  | { type: 'stepPlan'; revision: number; provider: ProviderId | null; goal: string; budget: number }
  | { type: 'stepNext'; revision: number; provider: ProviderId | null }
  | { type: 'stepBudget'; budget: number }
  | { type: 'stepCancel' }
  | { type: 'restoreHistory'; revision: number; provider: ProviderId | null }
  | { type: 'newThread'; revision: number }
  | { type: 'wipe' }
  | { type: 'refreshPlan' }
  | { type: 'upgrade'; plan?: 'personal-monthly' | 'personal-yearly' | 'founder-lifetime'; source?: Surface }
  | { type: 'restore' };

export type Reply =
  | { ok: true; state: PublicState; event?: SendEvent }
  | { ok: false; error: string; code?: 'provider-changed' | 'unknown-key' | 'refused-key' | 'ambiguous-failed' | 'over-cap' | 'free-limit' | 'personal' | 'step-budget' | 'no-access' | 'no-key' | 'http'; state?: PublicState };

export interface SendEvent {
  text: string;
  tokens: number;
  cost: number | null;
  split: boolean;
  suggestSplit: boolean;
  invite: boolean;
  /** Set on a step-plan reply. */
  step?: { index: number; total: number; budget: number; over: boolean };
}
