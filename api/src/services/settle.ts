// From "PayPal took the money" to "the buyer has a key", safe to repeat at every step.
//
// checkouts.status
//   CREATED     the PayPal order exists, capture was never tried: no money has moved
//   CAPTURING   capture was tried; the result is not recorded yet
//   PENDING     PayPal holds the payment (eCheck, review); no key until it completes
//   COMPLETED   the license exists
//   DECLINED    PayPal refused, or later refunded, the payment
//   ABANDONED   capture was tried but PayPal never took any money
//   REVIEW      paid, but a person has to look at it (wrong amount, no payer email)
//
// CAPTURING is written before PayPal is asked for the money. Whatever goes wrong after that
// (time-out, crash, database error), the row still says so, and recoverPayments() asks PayPal
// what really happened. Recovery only reads from PayPal; it never charges anybody.

import type { AppContext } from '../context.ts';
import { selectRows, write } from '../db/pool.ts';
import { resolveMailConfig } from '../emails/resolve-mail.ts';
import { addSeconds } from '../lib/time.ts';
import { validateLifetimeCoupon } from './coupons.ts';
import { fulfilPurchase, sendKeyEmail, type FulfilResult } from './fulfil.ts';
import { getCheckout, getCheckoutPrices } from './pay.ts';
import { resolvePayPal } from './paypal-store.ts';
import { capturePayPalOrder, getPayPalOrder, PayPalError, type PayPalOrderState } from './paypal.ts';

export interface SettleLog {
  error(fields: object, message: string): void;
  info(fields: object, message: string): void;
}

export type SettleOutcome =
  | { status: 'not_found' }
  | { status: 'coupon_unavailable'; message: string }
  /** PayPal answered, and took no money. */
  | { status: 'not_paid'; declined: boolean }
  /** PayPal holds the payment; the key follows when it completes. */
  | { status: 'pending' }
  /** Not known yet, or paid but not finished. Recovery takes over. */
  | { status: 'processing' }
  | { status: 'review' }
  | { status: 'fulfilled'; license: FulfilResult; emailSent: boolean };

/** An uncaptured order is given up after this long. */
const ABANDON_AFTER_SEC = 6 * 3600;
/** Leaves alone what a buyer's own request is probably still working on. */
const RECOVERY_MIN_AGE_SEC = 120;
const EMAIL_RETRY_DAYS = 30;
const RECOVERY_BATCH = 100;

type Checkout = NonNullable<Awaited<ReturnType<typeof getCheckout>>>;

async function setStatus(ctx: AppContext, orderId: string, status: string): Promise<void> {
  await write(ctx.db, 'UPDATE checkouts SET status = ? WHERE paypal_order_id = ?', [status, orderId]);
}

/** Bring our records in line with what PayPal says about the order. */
async function applyOrder(
  ctx: AppContext,
  checkout: Checkout,
  order: PayPalOrderState,
  log: SettleLog,
): Promise<SettleOutcome> {
  const orderId = checkout.paypal_order_id;
  const capture = order.capture;
  if (capture === null) return { status: 'not_paid', declined: false };

  if (capture.status === 'PENDING') {
    await setStatus(ctx, orderId, 'PENDING');
    return { status: 'pending' };
  }
  if (capture.status !== 'COMPLETED') {
    // DECLINED, FAILED, REFUNDED, PARTIALLY_REFUNDED
    await setStatus(ctx, orderId, 'DECLINED');
    log.info({ order_id: orderId, capture_status: capture.status }, 'payment not completed, no key issued');
    return { status: 'not_paid', declined: true };
  }

  const amountMatches =
    Number(capture.amount).toFixed(2) === Number(checkout.amount).toFixed(2) &&
    capture.currency === checkout.currency.toUpperCase();
  if (!amountMatches || order.payerEmail === null) {
    await setStatus(ctx, orderId, 'REVIEW');
    log.error(
      { order_id: orderId, capture_id: capture.id, amount_matches: amountMatches, has_email: order.payerEmail !== null },
      'PAID ORDER NEEDS A PERSON: no key was issued',
    );
    return { status: 'review' };
  }

  const license = await fulfilPurchase(
    { db: ctx.db, cipher: ctx.keyCipher, invoiceDir: (await resolveMailConfig(ctx)).dir, now: ctx.clock.now() },
    {
      paypalId: capture.id,
      plan: checkout.plan,
      amount: checkout.amount,
      currency: checkout.currency,
      payerEmail: order.payerEmail,
      payerId: order.payerId,
      couponCode: checkout.coupon_code,
      provider: 'paypal',
      rawJson: JSON.stringify(order.raw),
    },
  );
  await setStatus(ctx, orderId, 'COMPLETED');
  return { status: 'fulfilled', license, emailSent: await sendKeyEmail(ctx, license.licenseId) };
}

/** The buyer approved the order in PayPal: take the money and hand out the key. Repeatable. */
export async function settleCheckout(ctx: AppContext, orderId: string, log: SettleLog): Promise<SettleOutcome> {
  const paypal = await resolvePayPal(ctx);
  if (paypal === null) throw new Error('PayPal is not configured');
  const checkout = await getCheckout(ctx.db, orderId);
  if (checkout === null) return { status: 'not_found' };
  if (checkout.status === 'REVIEW') return { status: 'review' };

  if (!['CAPTURING', 'PENDING', 'COMPLETED'].includes(checkout.status)) {
    // The last moment to refuse: after the capture the buyer gets the key, coupon or not.
    if (checkout.coupon_code !== null) {
      const { lifetime } = await getCheckoutPrices(ctx.db);
      const coupon = await validateLifetimeCoupon(ctx.db, checkout.coupon_code, Number(lifetime), ctx.clock.now());
      if (!coupon.ok) return { status: 'coupon_unavailable', message: coupon.message };
    }
    await write(
      ctx.db,
      "UPDATE checkouts SET status = 'CAPTURING' WHERE paypal_order_id = ? AND status = ?",
      [orderId, checkout.status],
    );
  }

  try {
    let order: PayPalOrderState | null = null;
    let refusal: PayPalError | null = null;
    try {
      order = await capturePayPalOrder(paypal, orderId);
    } catch (err) {
      // Includes "already captured": a repeated call, or a first call whose answer got lost.
      if (err instanceof PayPalError && err.status < 500) refusal = err;
      log.info({ err, order_id: orderId }, 'paypal capture gave no result, reading the order');
    }
    if (order === null || order.capture === null || order.payerEmail === null) {
      order = await getPayPalOrder(paypal, orderId);
    }
    const outcome = await applyOrder(ctx, checkout, order, log);
    if (outcome.status === 'not_paid' && !outcome.declined) {
      // No answer from the capture call: the money may still move, so do not say "not paid".
      if (refusal === null) return { status: 'processing' };
      return { status: 'not_paid', declined: refusal.issue === 'INSTRUMENT_DECLINED' };
    }
    return outcome;
  } catch (err) {
    log.error({ err, order_id: orderId }, 'payment not settled yet, recovery will retry');
    return { status: 'processing' };
  }
}

/** Finish what a crash, a time-out or a mail failure left open. Runs on a timer in server.ts. */
export async function recoverPayments(ctx: AppContext, log: SettleLog): Promise<void> {
  const now = ctx.clock.now();
  const paypal = await resolvePayPal(ctx);

  if (paypal !== null) {
    const open = await selectRows<{ paypal_order_id: string; created_at: Date }>(
      ctx.db,
      `SELECT paypal_order_id, created_at FROM checkouts
        WHERE status IN ('CAPTURING', 'PENDING') AND created_at <= ?
        ORDER BY created_at DESC LIMIT ${RECOVERY_BATCH}`,
      [addSeconds(now, -RECOVERY_MIN_AGE_SEC)],
    );
    for (const { paypal_order_id: orderId, created_at: createdAt } of open) {
      const old = createdAt.getTime() <= addSeconds(now, -ABANDON_AFTER_SEC).getTime();
      try {
        const checkout = await getCheckout(ctx.db, orderId);
        if (checkout === null) continue;
        const outcome = await applyOrder(ctx, checkout, await getPayPalOrder(paypal, orderId), log);
        if (outcome.status === 'fulfilled') log.info({ order_id: orderId }, 'payment recovered, key issued');
        if (outcome.status === 'not_paid' && !outcome.declined && old) await setStatus(ctx, orderId, 'ABANDONED');
      } catch (err) {
        // PayPal forgets orders that were never paid. A PENDING one was paid: keep it.
        if (err instanceof PayPalError && err.status === 404 && old) {
          await write(
            ctx.db,
            "UPDATE checkouts SET status = 'ABANDONED' WHERE paypal_order_id = ? AND status = 'CAPTURING'",
            [orderId],
          );
          continue;
        }
        log.error({ err, order_id: orderId }, 'payment recovery failed, will retry');
      }
    }
  }

  // Keys whose email never went out. Without SMTP there is nothing to retry yet.
  if ((await resolveMailConfig(ctx)).mode !== 'smtp') return;
  const unsent = await selectRows<{ id: number; failures: number; last_failure: Date | null }>(
    ctx.db,
    `SELECT l.id, COUNT(e.id) AS failures, MAX(e.created_at) AS last_failure
       FROM payments p
       JOIN licenses l ON l.id = p.license_id
       LEFT JOIN email_log e ON e.license_id = l.id AND e.status = 'failed' AND e.template LIKE 'purchase%'
      WHERE p.kind = 'order' AND l.source = 'paypal' AND l.status = 'active'
        AND p.created_at BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM email_log s
                         WHERE s.license_id = l.id AND s.status = 'sent' AND s.template LIKE 'purchase%')
      GROUP BY l.id
      ORDER BY l.id DESC LIMIT ${RECOVERY_BATCH}`,
    [addSeconds(now, -EMAIL_RETRY_DAYS * 86_400), addSeconds(now, -RECOVERY_MIN_AGE_SEC)],
  );
  for (const row of unsent) {
    // 5, 10, 20 ... minutes after the last failure, at most 6 hours.
    const failures = Number(row.failures);
    const waitSec = failures === 0 ? 0 : Math.min(300 * 2 ** (failures - 1), 6 * 3600);
    if (row.last_failure !== null && addSeconds(row.last_failure, waitSec).getTime() > now.getTime()) continue;
    await sendKeyEmail(ctx, Number(row.id));
  }
}
