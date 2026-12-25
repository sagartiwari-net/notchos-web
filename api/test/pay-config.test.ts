// Payment settings come from the env file, and DEV checkout (free keys) stays local.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { devCheckoutAllowed } from '../src/services/pay.ts';
import { createHarness, type Harness } from './helpers/harness.ts';

const PAYPAL = { clientId: 'test-client', secret: 'test-secret', mode: 'sandbox' } as const;
const PURCHASE = { plan: 'lifetime', payer_email: 'free@example.com' };

describe('payment settings from the env file', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'notchos-pay-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Like systemd on the server: NOTCHOS_ENV_FILE is the only real environment variable. */
  function load(lines: string[]) {
    const file = join(dir, 'api.env');
    const base = [
      'DB_NAME=notchos',
      'DB_USER=u',
      'DB_PASSWORD=p',
      `KEY_ENC_SECRET=${Buffer.alloc(32, 7).toString('base64')}`,
      'SIGNING_KEY_FILE=/tmp/key.pem',
    ];
    writeFileSync(file, [...base, ...lines].join('\n'), { mode: 0o600 });
    return loadConfig({ NOTCHOS_ENV_FILE: file });
  }

  it('reads the PayPal credentials and mode', () => {
    const config = load(['PAYPAL_CLIENT_ID=id', 'PAYPAL_SECRET=s', 'PAYPAL_MODE=live']);
    expect(config.paypal).toEqual({ clientId: 'id', secret: 's', mode: 'live' });
    expect(load(['PAYPAL_CLIENT_ID=id']).paypal).toBeNull();
  });

  it('turns DEV checkout off on anything that looks like a server', () => {
    expect(devCheckoutAllowed(load(['NODE_ENV=production']))).toBe(false);
    // NODE_ENV forgotten: the public address or the proxy is enough.
    expect(devCheckoutAllowed(load(['SITE_URL=https://notch.sagartiwari.net']))).toBe(false);
    expect(devCheckoutAllowed(load(['TRUST_PROXY=loopback']))).toBe(false);
    expect(devCheckoutAllowed(load(['PAYPAL_CLIENT_ID=id', 'PAYPAL_SECRET=s']))).toBe(false);
  });

  it('keeps DEV checkout on a local machine', () => {
    expect(devCheckoutAllowed(load([]))).toBe(true);
    expect(devCheckoutAllowed(load(['SITE_URL=http://127.0.0.1:4312']))).toBe(true);
  });
});

describe('DEV checkout on a production server', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness({ config: { nodeEnv: 'production', siteUrl: 'https://notch.sagartiwari.net' } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('is not offered, and a direct call creates no license', async () => {
    const config = await h.get('/api/pay/config');
    expect(config.body).toMatchObject({ dev_checkout: false, paypal_ready: false });

    const res = await h.post('/api/pay/dev-purchase', PURCHASE);
    expect(res.status).toBe(403);
    expect(res.body.key).toBeUndefined();
    const rows = await h.sql.query<{ n: bigint }[]>('SELECT COUNT(*) AS n FROM licenses');
    expect(Number(rows[0]!.n)).toBe(0);
  });
});

describe('with PayPal configured', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness({ config: { paypal: PAYPAL } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('offers PayPal, never the secret, and refuses DEV checkout', async () => {
    const config = await h.get('/api/pay/config');
    expect(config.body).toMatchObject({
      dev_checkout: false,
      paypal_ready: true,
      paypal_client_id: 'test-client',
      paypal_mode: 'sandbox',
    });
    expect(JSON.stringify(config.body)).not.toContain('test-secret');
    expect((await h.post('/api/pay/dev-purchase', PURCHASE)).status).toBe(400);
  });
});
