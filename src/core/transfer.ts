import type { ChatMessage, ProviderId } from './types';

export type TransferMode = 'manual' | 'auto' | 'separate';
export type SwitchChoice = 'carry' | 'local';
type Conversation = {
  thread: ChatMessage[]; briefAvoided: number;
  /** The provider this text has already been sent to in a message, brief or batch. Unset means nobody the user chose has it yet. */
  sharedWith?: ProviderId | null;
};
export interface Conversations extends Conversation {
  active: ProviderId | null;
  inactive: Partial<Record<ProviderId, Conversation>>;
  transfer: TransferMode;
  carriedFrom: ProviderId | null;
  revision: number;
}

export const validMode = (mode: unknown): mode is TransferMode =>
  mode === 'manual' || mode === 'auto' || mode === 'separate';

// A carried chat is one temporary working copy. The original thread of each
// provider stays in inactive while that copy moves from provider to provider.
// This is local only. Never copy an attachment field, draft or key record.
export function activate(s: Conversations, next: ProviderId, choice?: SwitchChoice): void {
  if (s.active === next) return;
  const previous = s.active;
  const carry = previous && s.thread.length > 0 &&
    (s.transfer === 'auto' || (s.transfer === 'manual' && choice === 'carry'));
  const inactive = { ...s.inactive };
  if (previous && !s.carriedFrom)
    inactive[previous] = { thread: s.thread, briefAvoided: s.briefAvoided, sharedWith: s.sharedWith ?? null };
  if (carry) {
    s.carriedFrom ??= previous;
    s.thread = s.thread.map(({role,text}) => ({role,text}));
    // A new provider has no corresponding pre-split usage baseline.
    s.briefAvoided = 0;
    // The new provider has not seen this text. Nothing may send it until the user does.
    s.sharedWith = null;
  } else {
    s.thread = inactive[next]?.thread ?? [];
    s.briefAvoided = inactive[next]?.briefAvoided ?? 0;
    s.sharedWith = inactive[next]?.sharedWith ?? null;
    delete inactive[next];
    s.carriedFrom = null;
  }
  s.inactive = inactive;
  s.active = next;
  s.revision++;
}

export function restoreLocal(s: Conversations): void {
  if (!s.active || !s.carriedFrom) return;
  const previous = s.inactive[s.active];
  s.thread = previous?.thread ?? [];
  s.briefAvoided = previous?.briefAvoided ?? 0;
  s.sharedWith = previous?.sharedWith ?? null;
  delete s.inactive[s.active];
  s.carriedFrom = null;
  s.revision++;
}
