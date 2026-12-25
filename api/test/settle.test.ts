// A buyer who paid always ends up with a key. PayPal is a small fake behind fetch().

import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverPayments } from '../src/services/settle.ts';
import { createHarness, type Harness } from './helpers/harness.ts';

interface FakeOrder {
  amount: string;
  captureStatus: string | null;
  email: string | null;
  captureCalls: number;
}

const orders = new Map<string, FakeOrder>();
/** What goes wrong on the next capture call. */
let captureFault: 'timeout_before' | 'timeout_after' | 'declined' | null = null;
let readsFail = false;
/** Status a successful capture gets. */
let captureResult = 'COMPLETED';
let nextOrder = 1;

function orderJson(id: string, order: FakeOrder) {
  return {
    id,
    payer: order.email === null ? {} : { email_address: order.email, payer_id: 'PAYER1' },
    purchase_units: [
      {
        payments:
          order.captureStatus === null
            ? {}
            : {
                captures: [
                  { id: `CAP-${id}`, status: order.captureStatus, amount: { value: order.amount, currency_code: 'USD' } },
                ],
              },
      },
    ],
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

async function fakePayPal(url: string, init: RequestInit): Promise<Response> {
  const path = new URL(url).pathname;
  if (path === '/v1/oauth2/token') return json(200, { access_token: 't' });
  if (path === '/v2/checkout/orders') {
    const id = `ORDER${nextOrder++}`;
    const amount = JSON.parse(String(init.body)).purchase_units[0].amount.value;
    orders.set(id, { amount, captureStatus: null, email: `${id.toLowerCase()}@buyer.example`, captureCalls: 0 });
    return json(201, { id, status: 'CREATED' });
  }
  const [, id, action] = /^\/v2\/checkout\/orders\/(\w+)(\/capture)?$/.exec(path)!;
  const order = orders.get(id!)!;
  if (action === undefined) {
    if (readsFail) throw new TypeError('fetch failed');
    return json(200, orderJson(id!, order));
  }
  order.captureCalls++;
  const fault = captureFault;
  captureFault = null;
  if (fault === 'timeout_before') throw new TypeError('fetch failed');
  if (fault === 'declined') return json(422, { details: [{ issue: 'INSTRUMENT_DECLINED' }] });
  if (order.captureStatus !== null) return json(422, { details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] });
  order.captureStatus = captureResult;
  if (fault === 'timeout_after') throw new TypeError('fetch failed');
  return json(201, orderJson(id!, order));
}

let h: Harness;
let dir: string;
const log = { error: vi.fn(), info: vi.fn() };

async function buy(body: Record<string, unknown> = { plan: 'lifetime' }): Promise<string> {
  const res = await h.post('/api/pay/orders', body);
  expect(res.status).toBe(200);
  return res.body.order_id;
}
const capture = (id: string) => h.post(`/api/pay/orders/${id}/capture`, {});
const count = async (sql: string, values: unknown[] = []) => Number((await h.sql.query(sql, values))[0].n);
const licensesOf = (id: string) =>
  count('SELECT COUNT(*) AS n FROM licenses WHERE email = ?', [`${id.toLowerCase()}@buyer.example`]);
const statusOf = async (id: string) =>
  (await h.sql.query('SELECT status FROM checkouts WHERE paypal_order_id = ?', [id]))[0].status;
const recover = () => recoverPayments(h.ctx, log);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'notchos-settle-'));
  vi.stubEnv('MAIL_MODE', 'file');
  vi.stubEnv('MAIL_DIR', dir);
  vi.stubEnv('NOTCHOS_ENV_FILE', '');
  vi.stubGlobal('fetch', fakePayPal);
  h = await createHarness({ config: { paypal: { clientId: 'c', secret: 's', mode: 'sandbox' } } });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  captureFault = null;
  readsFail = false;
  captureResult = 'COMPLETED';
  // Rate limits count per minute.
  h.clock.advanceSeconds(61);
});

describe('capture', () => {
  it('gives the key in the answer while no email can be sent, and one license however often it is called', async () => {
    const id = await buy();
    const first = await capture(id);
    expect(first.body).toMatchObject({ ok: true, email_sent: false, license_email: `${id.toLowerCase()}@buyer.example` });
    expect(first.body.key).toMatch(/^NOS-/);
    const again = await capture(id);
    expect(again.body).toMatchObject({ ok: true, already_fulfilled: true, key: first.body.key });
    expect(await licensesOf(id)).toBe(1);
    expect(await statusOf(id)).toBe('COMPLETED');
  });

  it('finds the payment when the answer of PayPal got lost', async () => {
    const id = await buy();
    captureFault = 'timeout_after';
    expect((await capture(id)).body.ok).toBe(true);
    expect(await licensesOf(id)).toBe(1);
  });

  it('honours the price the buyer agreed to when the price changes before the capture', async () => {
    const id = await buy();
    await h.sql.query("UPDATE settings SET value = '20.00' WHERE name = 'price_lifetime'");
    const res = await capture(id);
    await h.sql.query("UPDATE settings SET value = '15.00' WHERE name = 'price_lifetime'");
    expect(res.body).toMatchObject({ ok: true, amount: '15.00' });
  });

  it('refuses a dead coupon before any money moves, and honours it once money moved', async () => {
    await h.sql.query("INSERT INTO coupons (code, kind, percent, max_redemptions) VALUES ('NOS-AAAA-BBBB', 'admin', 20, 5)");
    const dead = await buy({ plan: 'lifetime', coupon_code: 'NOS-AAAA-BBBB' });
    const paid = await buy({ plan: 'lifetime', coupon_code: 'NOS-AAAA-BBBB' });
    // The money of this one is taken, but our side does not learn about it yet.
    captureFault = 'timeout_after';
    readsFail = true;
    expect((await capture(paid)).body).toMatchObject({ ok: false, status: 'processing' });
    readsFail = false;

    await h.sql.query("UPDATE coupons SET status = 'void' WHERE code = 'NOS-AAAA-BBBB'");
    expect(await capture(dead)).toMatchObject({ status: 400, body: { status: 'coupon_unavailable' } });
    expect(orders.get(dead)!.captureCalls).toBe(0);
    expect((await capture(paid)).body).toMatchObject({ ok: true, amount: '12.00' });
    expect(await count("SELECT COUNT(*) AS n FROM invoices WHERE list_amount = 15 AND total_amount = 12")).toBe(1);
  });

  it('says so when the card is declined, and works with the next card', async () => {
    const id = await buy();
    captureFault = 'declined';
    expect(await capture(id)).toMatchObject({ status: 400, body: { status: 'not_paid', declined: true } });
    expect(await licensesOf(id)).toBe(0);
    expect((await capture(id)).body.ok).toBe(true);
  });

  it('never gives a key for the wrong amount or without an email, and flags the order', async () => {
    const wrong = await buy();
    orders.get(wrong)!.amount = '1.00';
    expect((await capture(wrong)).body).toMatchObject({ ok: false, status: 'review' });
    const nobody = await buy();
    orders.get(nobody)!.email = null;
    expect((await capture(nobody)).body).toMatchObject({ ok: false, status: 'review' });
    expect([await statusOf(wrong), await statusOf(nobody)]).toEqual(['REVIEW', 'REVIEW']);
    expect(await licensesOf(wrong)).toBe(0);
  });

  it('serves buyers who pay at the same moment, each with an own invoice', async () => {
    const ids = await Promise.all([1, 2, 3, 4, 5, 6].map(() => buy()));
    const answers = await Promise.all([...ids, ids[0]!].map(capture));
    expect(answers.map((a) => a.body.ok)).toEqual(Array(7).fill(true));
    expect(new Set(answers.map((a) => a.body.invoice_number)).size).toBe(6);
    expect(await licensesOf(ids[0]!)).toBe(1);
  });

  it('gives the key when the invoice file cannot be written', async () => {
    const blocked = join(dir, 'a-file');
    writeFileSync(blocked, '');
    vi.stubEnv('MAIL_DIR', blocked);
    const id = await buy();
    const res = await capture(id);
    vi.stubEnv('MAIL_DIR', dir);
    expect(res.body).toMatchObject({ ok: true, email_sent: false });
    expect(res.body.key).toMatch(/^NOS-/);
  });
});

describe('recovery', () => {
  it('issues the key when the buyer left and nothing was recorded', async () => {
    const id = await buy();
    captureFault = 'timeout_after';
    readsFail = true;
    expect((await capture(id)).body.status).toBe('processing');
    expect(await licensesOf(id)).toBe(0);

    h.clock.advanceSeconds(180);
    await recover(); // PayPal still not reachable
    expect(await statusOf(id)).toBe('CAPTURING');
    readsFail = false;
    await recover();
    await recover();
    expect(await licensesOf(id)).toBe(1);
    expect(await statusOf(id)).toBe('COMPLETED');
  });

  it('holds a pending payment without a key until PayPal completes it', async () => {
    const id = await buy();
    captureResult = 'PENDING';
    expect((await capture(id)).body).toMatchObject({ ok: false, status: 'pending' });
    h.clock.advanceDays(3);
    await recover();
    expect(await licensesOf(id)).toBe(0);
    orders.get(id)!.captureStatus = 'COMPLETED';
    await recover();
    expect(await licensesOf(id)).toBe(1);
  });

  it('never charges anybody, and gives up on orders that were not paid', async () => {
    const id = await buy();
    captureFault = 'timeout_before';
    expect((await capture(id)).body.status).toBe('processing');
    h.clock.advanceSeconds(600);
    await recover();
    expect(await statusOf(id)).toBe('CAPTURING');
    h.clock.advanceSeconds(6 * 3600);
    await recover();
    expect(await statusOf(id)).toBe('ABANDONED');
    expect(orders.get(id)!.captureCalls).toBe(1);
    expect(await licensesOf(id)).toBe(0);
  });
});

describe('key email through the SMTP settings of the admin panel', () => {
  let smtp: Server;
  let accept = false;
  let mails = 0;

  beforeAll(async () => {
    // Just enough SMTP for one message per connection.
    smtp = createServer((socket) => {
      let data = false;
      socket.on('error', () => {});
      socket.write('220 test\r\n');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        for (;;) {
          if (data) {
            const end = buffer.indexOf('\r\n.\r\n');
            if (end === -1) return;
            buffer = buffer.slice(end + 5);
            data = false;
            mails++;
            socket.write('250 ok\r\n');
            continue;
          }
          const eol = buffer.indexOf('\r\n');
          if (eol === -1) return;
          const line = buffer.slice(0, eol).toUpperCase();
          buffer = buffer.slice(eol + 2);
          if (line.startsWith('EHLO')) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
          else if (line.startsWith('AUTH')) socket.write(accept ? '235 ok\r\n' : '535 no\r\n');
          else if (line === 'DATA') {
            data = true;
            socket.write('354 go\r\n');
          } else if (line === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
    await new Promise<void>((done) => smtp.listen(0, '127.0.0.1', done));
    const pass = h.ctx.secretBox.encrypt(Buffer.from('test-pass'), 'setting:mail_smtp_pass');
    const settings = {
      mail_mode: 'smtp',
      mail_smtp_host: '127.0.0.1',
      mail_smtp_port: String((smtp.address() as { port: number }).port),
      mail_smtp_secure: 'false',
      mail_smtp_user: 'shop@example.com',
      mail_smtp_pass: pass,
    };
    for (const [name, value] of Object.entries(settings)) {
      await h.sql.query('INSERT INTO settings (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [name, value]);
    }
  });
  afterAll(() => new Promise<void>((done) => smtp.close(() => done())));
  afterEach(() => {
    accept = false;
  });

  it('shows the key when the mail fails, sends it later exactly once, then stops showing it', async () => {
    // Everything bought by the tests above has no email yet: get that out of the way.
    accept = true;
    h.clock.advanceSeconds(180);
    await recover();
    accept = false;

    const id = await buy();
    const failed = await capture(id);
    expect(failed.body).toMatchObject({ ok: true, email_sent: false });
    expect(failed.body.key).toMatch(/^NOS-/);
    expect(await count("SELECT COUNT(*) AS n FROM email_log WHERE status = 'failed' AND to_email LIKE ?", [`${id}@%`])).toBe(1);

    accept = true;
    const before = mails;
    h.clock.advanceSeconds(150);
    await recover(); // too early: five minutes after a failure
    expect(mails).toBe(before);
    h.clock.advanceSeconds(300);
    await recover();
    await recover();
    expect(mails).toBe(before + 1);

    const later = await capture(id);
    expect(later.body).toMatchObject({ ok: true, email_sent: true });
    expect(later.body.key).toBeUndefined();
  });
});
