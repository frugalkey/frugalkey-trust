import { cacheSaving } from './savings';
import type { Price, Usage } from './types';

// Match the signed extension ID, including Chrome-store installations in Edge.
// No UA sniffing or network lookup. Unknown IDs get no invitation.
export function reviewLink(id: string): string | null {
  switch (id) {
    case 'liedjfldgldecblejjbeidieolfljkhb':
      return 'https://chromewebstore.google.com/detail/liedjfldgldecblejjbeidieolfljkhb/reviews';
    case 'blhlipekfddbigjlijkdbmdejgcaennk':
      return 'https://microsoftedge.microsoft.com/addons/detail/blhlipekfddbigjlijkdbmdejgcaennk';
    case 'extension@frugalkey.com':
      return 'https://addons.mozilla.org/firefox/addon/frugalkey/reviews/';
    default: return null;
  }
}

// Compare only provider-reported cache tokens with normal input. Estimated
// tokens avoided by trimming or splitting never qualify a conversation.
export function cacheDiscount(u: Usage, p: Price | null): number {
  if (!p?.verified || p.input == null || p.cacheRead == null ||
      (u.cacheWrite && p.cacheWrite == null)) return 0;
  // Same rule as the meter, including 1-hour cache writes at twice the input rate.
  return cacheSaving(u, p) ?? 0;
}

export interface ReviewProgress {
  cacheNet: number;
  offered: boolean;
}

export function reviewDue(progress: ReviewProgress, firstRun: number | null, now = Date.now()): boolean {
  return !progress.offered && firstRun != null && firstRun > 0 &&
    now - firstRun >= 3 * 86_400_000 && progress.cacheNet >= 0.01;
}
