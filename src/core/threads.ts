import type { ChatMessage } from './types';

/** Rough pre-send estimate (about 4 characters a token). Real counts come from usage after each call. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

export function messageTokens(m: ChatMessage, includeAttachment: boolean): number {
  return estimateTokens(m.text) + (includeAttachment && m.attachment ? estimateTokens(m.attachment) : 0);
}

/**
 * Trim context before sending: attachments (page reads, tool output) are kept
 * only on the latest user turn. Returns the trimmed messages and how many
 * tokens were kept out, which feeds the savings baseline.
 */
export function trimForSend(messages: ChatMessage[]): { messages: ChatMessage[]; avoided: number } {
  const lastUser = messages.map(m => m.role).lastIndexOf('user');
  let avoided = 0;
  const out = messages.map((m, i) => {
    if (m.attachment && i !== lastUser) {
      avoided += estimateTokens(m.attachment);
      return { role: m.role, text: m.text };
    }
    return m;
  });
  return { messages: out, avoided };
}

export interface SplitPolicy {
  /** Split once the estimated request size passes this many tokens. */
  maxThreadTokens: number;
}

export const DEFAULT_SPLIT: SplitPolicy = { maxThreadTokens: 60_000 };

export function threadSize(messages: ChatMessage[]): number {
  return messages.reduce((n, m) => n + messageTokens(m, false), 0);
}

export function shouldSplit(messages: ChatMessage[], policy: SplitPolicy = DEFAULT_SPLIT): boolean {
  return threadSize(messages) > policy.maxThreadTokens;
}

export const BRIEF_INSTRUCTION =
  'Write a Carry-Over Brief of this conversation for a fresh thread, under 200 words: ' +
  'the goal, confirmed facts and decisions, completed steps, open questions, and the exact next step. ' +
  'Plain sentences, no preamble.';

/** The fresh thread starts from the brief alone; returns the tokens no longer re-sent each turn. */
export function startFromBrief(old: ChatMessage[], brief: string, label = 'Carry-Over Brief'): { messages: ChatMessage[]; avoidedPerTurn: number } {
  const seed: ChatMessage = { role: 'user', text: `${label} from the previous thread:\n${brief}` };
  return { messages: [seed], avoidedPerTurn: Math.max(0, threadSize(old) - messageTokens(seed, false)) };
}
