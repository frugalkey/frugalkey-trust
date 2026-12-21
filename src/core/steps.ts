/**
 * Step plan with a budget per step (0.5.0, Personal).
 *
 * 1. One planning request turns the goal into a short list of steps.
 * 2. Each step is sent on its own. Before sending, the output limit is cut so the
 *    step's worst case (estimated input plus the full output limit, at list price)
 *    fits the per-step budget. If even a minimal reply can't fit, the run stops
 *    and asks instead of sending.
 * 3. After each step the real cost is shown. A step that still went over (the
 *    input estimate is about 4 characters a token) stops the run.
 *
 * The worker never loops on its own: each step is one request from the panel.
 */
import type { Price } from './types';

export const MAX_STEPS = 6;
export const MIN_STEP_OUTPUT = 256;
export const MAX_STEP_OUTPUT = 4096;
/** Planning replies are short. */
export const PLAN_OUTPUT = 1024;
/** Covers the gap between the 4-characters-a-token estimate and real tokenizers. */
export const INPUT_MARGIN = 1.3;
export const MIN_BUDGET = 0.01;
export const MAX_BUDGET = 10;
export const DEFAULT_BUDGET = 0.25;

export const PLAN_INSTRUCTION =
  `Break the request above into at most ${MAX_STEPS} steps that can each be done in one reply. ` +
  'Do not do any of the work yet. Reply with JSON only, no prose and no code fence: ' +
  '{"steps":[{"title":"short title","instruction":"what to produce in this step"}]}. ' +
  'Each step must stand on its own given the earlier steps\' results. Prefer fewer steps.';

export interface PlannedStep { title: string; instruction: string }

const clean = (s: unknown, max: number) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Read the model's plan. Accepts strict JSON, JSON inside a code fence or prose, or a numbered list. */
export function parsePlan(text: string): PlannedStep[] | null {
  const body = text.trim();
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const raw = JSON.parse(body.slice(start, end + 1));
      if (Array.isArray(raw?.steps)) {
        const steps = raw.steps
          .map((x: any) => ({ title: clean(x?.title, 80), instruction: clean(x?.instruction, 600) }))
          .filter((x: PlannedStep) => x.title || x.instruction)
          .map((x: PlannedStep) => ({ title: x.title || x.instruction.slice(0, 60), instruction: x.instruction || x.title }));
        if (steps.length) return steps.slice(0, MAX_STEPS);
      }
    } catch { /* fall through to a list */ }
  }
  const lines = body.split('\n').map(l => l.match(/^\s*(?:\d+[.)]|[-*])\s+(.+)$/)?.[1]).filter((x): x is string => !!x);
  if (lines.length < 2) return null;
  return lines.slice(0, MAX_STEPS).map(l => {
    const [title, ...rest] = l.split(/:\s+|\s+[-–]\s+/);
    const t = clean((title ?? l).replace(/\*\*/g, ''), 80);
    return { title: t, instruction: clean(rest.join(': ') || l, 600) };
  });
}

export function stepMessage(step: PlannedStep, index: number, total: number): string {
  return `Step ${index + 1} of ${total}: ${step.title}\n${step.instruction}\nDo only this step. Keep it complete but concise.`;
}

/** Worst-case cost of a request at list price, using the padded input estimate. */
export function worstCase(p: Price, inputTokens: number, maxOutput: number): number | null {
  if (p.input == null || p.output == null) return null;
  return (inputTokens * INPUT_MARGIN * p.input + maxOutput * p.output) / 1_000_000;
}

/**
 * The largest output limit that keeps the worst case within budget, capped at
 * `ceiling`. Null when the price is unknown or even a minimal reply won't fit.
 */
export function fitOutput(p: Price | null, inputTokens: number, budget: number, ceiling = MAX_STEP_OUTPUT): number | null {
  if (!p?.verified || p.input == null || p.output == null || p.output <= 0) return null;
  const left = budget - (inputTokens * INPUT_MARGIN * p.input) / 1_000_000;
  const tokens = Math.min(ceiling, Math.floor((left * 1_000_000) / p.output));
  return tokens >= MIN_STEP_OUTPUT ? tokens : null;
}

export const validBudget = (b: unknown): b is number =>
  typeof b === 'number' && Number.isFinite(b) && b >= MIN_BUDGET && b <= MAX_BUDGET;

export type StepStatus = 'pending' | 'done' | 'over' | 'skipped';

export interface StepRun {
  goal: string;
  budget: number;
  steps: (PlannedStep & { status: StepStatus; cost: number | null; outputLimit?: number })[];
  /** Cost of the planning request. */
  planCost: number | null;
  /** Why the run is paused, if it is. */
  stopped: null | 'budget' | 'over' | 'cap' | 'error';
}

export const nextStep = (r: StepRun | null): number => r ? r.steps.findIndex(s => s.status === 'pending') : -1;
export const runSpent = (r: StepRun): number => (r.planCost ?? 0) + r.steps.reduce((n, s) => n + (s.cost ?? 0), 0);
