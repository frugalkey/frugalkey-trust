export interface SpendCap {
  daily: number | null;
  monthly: number | null;
}

export interface SpendState {
  day: string;
  month: string;
  daySpent: number;
  monthSpent: number;
}

export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const monthKey = (d: Date) => dayKey(d).slice(0, 7);

/** Roll the counters over when the local day or month changes. */
export function rollover(s: SpendState | null, now = new Date()): SpendState {
  const day = dayKey(now), month = monthKey(now);
  if (!s) return { day, month, daySpent: 0, monthSpent: 0 };
  return {
    day,
    month,
    daySpent: s.day === day ? s.daySpent : 0,
    monthSpent: s.month === month ? s.monthSpent : 0,
  };
}

export function addSpend(s: SpendState, dollars: number, now = new Date()): SpendState {
  const r = rollover(s, now);
  return { ...r, daySpent: r.daySpent + dollars, monthSpent: r.monthSpent + dollars };
}

export type CapCheck = { ok: true } | { ok: false; which: 'daily' | 'monthly'; limit: number; spent: number };

/** Checks recorded spend. The worker separately checks for unpriced models. */
export function checkCap(cap: SpendCap, s: SpendState, now = new Date()): CapCheck {
  const r = rollover(s, now);
  if (cap.daily != null && r.daySpent >= cap.daily) return { ok: false, which: 'daily', limit: cap.daily, spent: r.daySpent };
  if (cap.monthly != null && r.monthSpent >= cap.monthly) return { ok: false, which: 'monthly', limit: cap.monthly, spent: r.monthSpent };
  return { ok: true };
}
