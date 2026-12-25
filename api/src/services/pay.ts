// Checkout helpers: prices, checkout rows, and a local DEV purchase path until PayPal credentials exist.

import { randomBytes } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db/pool.ts';
import { selectOne, write } from '../db/pool.ts';
import { lifetimePriceAfterCoupon, normalizeCouponCode, validateLifetimeCoupon } from './coupons.ts';
import type { LicensePlan } from './licenses.ts';

export async function getCheckoutPrices(db: Db): Promise<{ monthly: string; lifetime: string }> {
  const monthly = await selectOne<{ value: string }>(db, "SELECT value FROM settings WHERE name = 'price_monthly'");
  const lifetime = await selectOne<{ value: string }>(db, "SELECT value FROM settings WHERE name = 'price_lifetime'");
  return {
    monthly: monthly?.value && /^\d+(\.\d{1,2})?$/.test(monthly.value) ? Number(monthly.value).toFixed(2) : '3.00',
    lifetime:
      lifetime?.value && /^\d+(\.\d{1,2})?$/.test(lifetime.value) ? Number(lifetime.value).toFixed(2) : '15.00',
  };
}

/**
 * DEV checkout gives out a license key without payment, so it is only for this machine.
 * NODE_ENV alone is not trusted (it defaults to development when it is missing): a public
 * SITE_URL or a reverse proxy in front also turns it off.
 */
export function devCheckoutAllowed(
  config: Pick<Config, 'nodeEnv' | 'paypal' | 'siteUrl' | 'trustProxy'>,
): boolean {
  if (config.nodeEnv === 'production' || config.paypal !== null || config.trustProxy) return false;
  if (config.siteUrl === undefined) return true;
  return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.siteUrl).hostname);
}

export async function quoteAmount(
  db: Db,
  plan: LicensePlan,
  couponCode: string | null,
  now: Date,
): Promise<{ amount: string; couponCode: string | null; percent: number | null }> {
  const prices = await getCheckoutPrices(db);
  if (plan === 'monthly') {
    if (couponCode) throw new Error('Coupons apply only to Lifetime.');
    return { amount: prices.monthly, couponCode: null, percent: null };
  }
  if (!couponCode) return { amount: prices.lifetime, couponCode: null, percent: null };
  const validated = await validateLifetimeCoupon(db, couponCode, Number(prices.lifetime), now);
  if (!validated.ok) throw new Error(validated.message);
  return { amount: validated.amountAfter, couponCode: validated.code, percent: validated.percent };
}

export async function recordCheckout(
  db: Db,
  input: { orderId: string; plan: LicensePlan; amount: string; currency: string; couponCode: string | null },
  now: Date,
): Promise<void> {
  await write(
    db,
    `INSERT INTO checkouts (paypal_order_id, plan, amount, currency, coupon_code, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'CREATED', ?)`,
    [input.orderId, input.plan, input.amount, input.currency, input.couponCode, now],
  );
}

export async function getCheckout(db: Db, orderId: string) {
  return selectOne<{
    paypal_order_id: string;
    plan: LicensePlan;
    amount: string;
    currency: string;
    coupon_code: string | null;
    status: string;
  }>(
    db,
    `SELECT paypal_order_id, plan, amount, currency, coupon_code, status
       FROM checkouts WHERE paypal_order_id = ?`,
    [orderId],
  );
}

export function newDevOrderId(): string {
  return `DEV-${randomBytes(12).toString('hex')}`;
}

export { lifetimePriceAfterCoupon, normalizeCouponCode };
