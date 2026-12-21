/**
 * Founder lifetime license (0.5.0): one payment, Personal for as long as Frugalkey
 * is offered. Limited to the first 100 buyers. ExtensionPay can't count sales, so
 * the owner archives the plan in ExtensionPay after the 100th, and the panel stops
 * showing it because the offer appears only while ExtensionPay lists the plan.
 * The plan list request carries no user data.
 */
export const FOUNDER_PLAN = 'founder-lifetime';
export const OFFERS_TTL = 6 * 3_600_000;

export interface Offer { cents: number; currency: string }
export interface Offers { founder: Offer | null; checkedAt: number }

export const noOffers = (): Offers => ({ founder: null, checkedAt: 0 });

const oneTime = (interval: unknown) => interval == null || interval === 'once' || interval === 'one_time';

/** The founder offer from ExtensionPay's current plans, or null if it isn't listed as a one-time plan. */
export function founderOffer(plans: unknown): Offer | null {
  if (!Array.isArray(plans)) return null;
  const p = plans.find((x: any) => x?.nickname === FOUNDER_PLAN);
  if (!p || !oneTime(p.interval)) return null;
  const cents = Number(p.unitAmountCents);
  const currency = typeof p.currency === 'string' ? p.currency.toUpperCase() : '';
  return Number.isInteger(cents) && cents > 0 && /^[A-Z]{3}$/.test(currency) ? { cents, currency } : null;
}

/** Whether a paid license is the one-time founder license rather than a subscription. */
export function isLifetime(user: { paid?: unknown; plan?: { nickname?: unknown; interval?: unknown } | null }): boolean {
  return user.paid === true && !!user.plan && (user.plan.nickname === FOUNDER_PLAN || oneTime(user.plan.interval));
}

export function formatPrice(o: Offer): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: o.currency, minimumFractionDigits: o.cents % 100 ? 2 : 0 }).format(o.cents / 100);
}
