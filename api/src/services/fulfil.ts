// Fulfil a paid checkout: payment row + license + coupon redeem + invoice, then the email.
// Idempotent on paypal_id (unique).
//
// The money is already taken when fulfilPurchase runs, so nothing the buyer agreed to is
// checked again here: a price change or a coupon that ended in between never costs the key.

import { readFileSync } from 'node:fs';
import type { LicenseKeyCipher } from '../crypto/license-key.ts';
import type { Db } from '../db/pool.ts';
import { isDuplicateKeyError, selectOne, withTransaction, write } from '../db/pool.ts';
import type { CoreContext } from '../context.ts';
import { logEmail } from '../emails/email-log.ts';
import { sendTemplate } from '../emails/mailer.ts';
import { resolveMailConfig } from '../emails/resolve-mail.ts';
import { addDays } from '../lib/time.ts';
import { getCouponByCode, lifetimePriceAfterCoupon, normalizeCouponCode } from './coupons.ts';
import { createInvoice } from './invoices.ts';
import { createLicense, getLicense, type LicensePlan } from './licenses.ts';

export interface FulfilInput {
  paypalId: string;
  plan: LicensePlan;
  amount: string;
  currency: string;
  payerEmail: string;
  payerId: string | null;
  couponCode: string | null;
  provider: 'paypal' | 'manual';
  rawJson?: string | null;
}

export interface FulfilResult {
  licenseId: number;
  key: string;
  email: string;
  plan: LicensePlan;
  invoiceNumber: string;
  amount: string;
  alreadyFulfilled: boolean;
}

interface FulfilDeps {
  db: Db;
  cipher: LicenseKeyCipher;
  /** Invoice PDFs go to <invoiceDir>/invoices. */
  invoiceDir: string;
  now: Date;
}

async function findFulfilled(deps: FulfilDeps, paypalId: string): Promise<FulfilResult | null> {
  const payment = await selectOne<{ license_id: number | null; amount: string }>(
    deps.db,
    'SELECT license_id, amount FROM payments WHERE paypal_id = ?',
    [paypalId],
  );
  if (payment === null || payment.license_id === null) return null;
  const license = await getLicense(deps.db, payment.license_id);
  if (license === null) return null;
  const invoice = await selectOne<{ number: string }>(
    deps.db,
    'SELECT number FROM invoices WHERE license_id = ? ORDER BY id DESC LIMIT 1',
    [license.id],
  );
  return {
    licenseId: license.id,
    key: deps.cipher.decrypt(license.key_enc, license.key_hash),
    email: license.email,
    plan: license.plan,
    invoiceNumber: invoice?.number ?? '',
    amount: Number(payment.amount).toFixed(2),
    alreadyFulfilled: true,
  };
}

export async function fulfilPurchase(deps: FulfilDeps, input: FulfilInput): Promise<FulfilResult> {
  // A duplicate key means somebody else was faster: with this payment (then it is found on
  // the next round) or with the next invoice number (then the next round takes a new one).
  for (let attempt = 1; ; attempt++) {
    const existing = await findFulfilled(deps, input.paypalId);
    if (existing !== null) return existing;
    try {
      return await createPurchase(deps, input);
    } catch (err) {
      if (!isDuplicateKeyError(err) || attempt >= 10) throw err;
    }
  }
}

/** What the plan cost before the coupon: today's price when it explains what was paid. */
async function listAmountFor(db: Db, paid: string, percent: number | null): Promise<string> {
  if (percent === null) return paid;
  const row = await selectOne<{ value: string }>(db, "SELECT value FROM settings WHERE name = 'price_lifetime'");
  const list = Number(row?.value ?? '15.00');
  if (lifetimePriceAfterCoupon(list, percent) === paid) return list.toFixed(2);
  return (Number(paid) / (1 - percent / 100)).toFixed(2);
}

async function createPurchase(deps: FulfilDeps, input: FulfilInput): Promise<FulfilResult> {
  const paid = Number(input.amount).toFixed(2);
  const code = input.couponCode === null ? null : normalizeCouponCode(input.couponCode);
  const coupon = code === null ? null : await getCouponByCode(deps.db, code);
  const couponId = coupon?.id ?? null;
  const couponPercent = coupon?.percent ?? null;
  const listAmount = await listAmountFor(deps.db, paid, couponPercent);

  return withTransaction(deps.db, async (tx): Promise<FulfilResult> => {
    const expiresAt = input.plan === 'monthly' ? addDays(deps.now, 30) : null;
    const license = await createLicense(
      tx,
      deps.cipher,
      {
        email: input.payerEmail,
        plan: input.plan,
        expiresAt,
        periodEnd: expiresAt,
        autoRenew: false,
        source: input.provider === 'paypal' ? 'paypal' : 'manual',
        payerId: input.payerId,
        note: input.couponCode ? `coupon ${input.couponCode}` : null,
      },
      deps.now,
    );

    const pay = await write(
      tx,
      `INSERT INTO payments
         (license_id, kind, paypal_id, amount, currency, payer_email, payer_id, status, raw_json, created_at)
       VALUES (?, 'order', ?, ?, ?, ?, ?, 'COMPLETED', ?, ?)`,
      [
        license.id,
        input.paypalId,
        paid,
        input.currency.toUpperCase(),
        input.payerEmail,
        input.payerId,
        input.rawJson ?? null,
        deps.now,
      ],
    );

    if (couponId !== null && couponPercent !== null) {
      await write(
        tx,
        `INSERT INTO coupon_redemptions
           (coupon_id, payment_id, license_id, payer_email, payer_id, amount_before, amount_after, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          couponId,
          pay.insertId,
          license.id,
          input.payerEmail,
          input.payerId,
          listAmount,
          paid,
          deps.now,
        ],
      );
      await write(
        tx,
        `UPDATE coupons
            SET redemption_count = redemption_count + 1,
                status = IF(redemption_count + 1 >= max_redemptions, 'used', status),
                updated_at = ?
          WHERE id = ? AND status = 'active' AND redemption_count < max_redemptions`,
        [deps.now, couponId],
      );
    }

    const discount = (Number(listAmount) - Number(paid)).toFixed(2);
    const invoice = await createInvoice(
      tx,
      {
        paymentId: pay.insertId,
        licenseId: license.id,
        payerEmail: input.payerEmail,
        plan: input.plan,
        listAmount,
        discountAmount: discount,
        totalAmount: paid,
        couponId,
        couponPercent,
        provider: input.provider === 'paypal' ? 'paypal' : 'manual',
      },
      deps.now,
      deps.invoiceDir,
    );

    return {
      licenseId: license.id,
      key: license.key,
      email: input.payerEmail,
      plan: input.plan,
      invoiceNumber: invoice.number,
      amount: paid,
      alreadyFulfilled: false,
    };
  });
}

/**
 * Email the key and the invoice of a bought license, unless that already happened. Never
 * throws: the license exists, and recovery sends the mail later. Uses the SMTP settings of
 * the admin panel. Returns true only when the buyer really got (or had got) the email.
 */
export async function sendKeyEmail(ctx: CoreContext, licenseId: number): Promise<boolean> {
  const now = ctx.clock.now();
  let to = '';
  let template: 'purchase_lifetime' | 'purchase_monthly' = 'purchase_lifetime';
  try {
    const license = await getLicense(ctx.db, licenseId);
    if (license === null || license.status !== 'active') return false;
    to = license.email;
    template = license.plan === 'lifetime' ? 'purchase_lifetime' : 'purchase_monthly';

    const sent = await selectOne(
      ctx.db,
      "SELECT id FROM email_log WHERE license_id = ? AND status = 'sent' AND template LIKE 'purchase%' LIMIT 1",
      [licenseId],
    );
    if (sent !== null) return true;

    const invoice = await selectOne<{ number: string; pdf_path: string | null }>(
      ctx.db,
      'SELECT number, pdf_path FROM invoices WHERE license_id = ? ORDER BY id DESC LIMIT 1',
      [licenseId],
    );
    let attachment: { filename: string; content: Buffer } | undefined;
    try {
      if (invoice?.pdf_path) attachment = { filename: `${invoice.number}.pdf`, content: readFileSync(invoice.pdf_path) };
    } catch {
      // No file: the key matters more than the PDF.
    }

    const result = await sendTemplate(
      await resolveMailConfig(ctx),
      template,
      {
        email: to,
        key: ctx.keyCipher.decrypt(license.key_enc, license.key_hash),
        expiresAt: license.expires_at?.toISOString().slice(0, 10),
      },
      attachment,
    );
    const status = result.mode === 'smtp' ? 'sent' : 'file';
    await logEmail(ctx.db, { to, template, status, licenseId, createdAt: now });
    return status === 'sent';
  } catch (err) {
    await logEmail(ctx.db, {
      to,
      template,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      licenseId,
      createdAt: now,
    }).catch(() => {});
    return false;
  }
}

export function maskEmail(email: string): string {
  const [user, domain] = email.split('@');
  if (!user || !domain) return '•••';
  const head = user.slice(0, 1);
  return `${head}•••@${domain}`;
}
