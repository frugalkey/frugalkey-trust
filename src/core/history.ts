/**
 * Bring back full history (0.5.0).
 *
 * A split or a start-over replaces the thread with a short brief. The full thread
 * it replaced is kept on this device so the user can bring it back if the brief
 * missed something. Bringing it back costs more: the next request re-sends it all.
 * Kept per provider, newest first, within a size limit; never sent anywhere.
 */
import type { ChatMessage, ProviderId } from './types';

export const MAX_ARCHIVES = 3;
/** Characters across all archives. chrome.storage.local holds about 10 MB. */
export const MAX_ARCHIVE_CHARS = 1_500_000;

export interface Archived {
  provider: ProviderId;
  /** The brief that replaced this history; restoring requires the thread to still start with it. */
  seed: string;
  messages: ChatMessage[];
  at: number;
}

const size = (m: ChatMessage[]) => m.reduce((n, x) => n + x.text.length + (x.attachment?.length ?? 0), 0);

/** Keep the replaced thread. The oldest archives go first when over the limits. */
export function archive(list: Archived[], entry: Archived): Archived[] {
  if (!entry.messages.length) return list;
  const out = [entry, ...list].slice(0, MAX_ARCHIVES);
  // Attachments are what makes a thread large and were trimmed before sending anyway.
  let kept = out.map(a => size(a.messages) > MAX_ARCHIVE_CHARS ? { ...a, messages: a.messages.map(({ attachment: _, ...m }) => m) } : a);
  while (kept.length > 1 && kept.reduce((n, a) => n + size(a.messages), 0) > MAX_ARCHIVE_CHARS) kept = kept.slice(0, -1);
  return kept.filter(a => size(a.messages) <= MAX_ARCHIVE_CHARS);
}

/** The archive the current thread was split from, if it can still be restored. */
export function restorable(list: Archived[], provider: ProviderId | null, thread: ChatMessage[]): Archived | null {
  if (!provider || !thread.length) return null;
  return list.find(a => a.provider === provider && thread[0]?.role === 'user' && thread[0].text === a.seed) ?? null;
}

/** The full history followed by everything said since the brief. */
export function restore(a: Archived, thread: ChatMessage[]): ChatMessage[] {
  return [...a.messages, ...thread.slice(1)];
}

export function historyTokens(a: Archived): number {
  return Math.ceil(a.messages.reduce((n, m) => n + m.text.length, 0) / 4);
}
