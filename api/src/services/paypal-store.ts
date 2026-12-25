// Where the PayPal credentials come from.
//
// The owner can enter them on the admin Settings page (stored in the settings table, the
// secret encrypted with KEY_ENC_SECRET like the SMTP password) or put them in the env file.
// Settings win when both the client id and the secret are stored there.

import type { AppContext } from '../context.ts';
import type { Queryable } from '../db/pool.ts';
import { selectRows } from '../db/pool.ts';
import type { PayPalConfig } from './paypal.ts';

export const PAYPAL_SECRET_AAD = 'setting:paypal_secret';

export type PayPalMode = PayPalConfig['mode'];

/** What the Settings page shows. The secret itself never leaves the server. */
export interface PayPalStatus {
  /** True when the Buy buttons work. */
  ready: boolean;
  /** Which credentials are in use right now. */
  source: 'settings' | 'env' | 'none';
  /** Mode of the credentials in use; for 'none' the mode stored in settings. */
  mode: PayPalMode;
  /** Stored in settings. The client id is public: the site sends it to every browser. */
  client_id: string | null;
  secret_set: boolean;
  /** PAYPAL_CLIENT_ID and PAYPAL_SECRET are both in the env file. */
  env_set: boolean;
}

interface Stored {
  clientId: string | null;
  secretEnc: string | null;
  mode: PayPalMode;
}

type Deps = Pick<AppContext, 'db' | 'secretBox' | 'config'>;

export async function readStoredPayPal(q: Queryable): Promise<Stored> {
  const rows = await selectRows<{ name: string; value: string }>(
    q,
    "SELECT name, value FROM settings WHERE name IN ('paypal_client_id', 'paypal_secret', 'paypal_mode')",
  );
  const values = new Map(rows.map((row) => [row.name, row.value.trim()]));
  return {
    clientId: values.get('paypal_client_id') || null,
    secretEnc: values.get('paypal_secret') || null,
    mode: values.get('paypal_mode') === 'live' ? 'live' : 'sandbox',
  };
}

/** The credentials to use for this request, or null when checkout is off. */
export async function resolvePayPal(ctx: Deps): Promise<PayPalConfig | null> {
  const stored = await readStoredPayPal(ctx.db);
  if (stored.clientId !== null && stored.secretEnc !== null) {
    try {
      const secret = ctx.secretBox.decrypt(stored.secretEnc, PAYPAL_SECRET_AAD).toString('utf8');
      return { clientId: stored.clientId, secret, mode: stored.mode };
    } catch {
      // Encrypted with another KEY_ENC_SECRET: unusable. Fall back to the env file.
    }
  }
  return ctx.config.paypal;
}

export async function payPalStatus(ctx: Deps): Promise<PayPalStatus> {
  const stored = await readStoredPayPal(ctx.db);
  const active = await resolvePayPal(ctx);
  const fromSettings = active !== null && active !== ctx.config.paypal;
  return {
    ready: active !== null,
    source: active === null ? 'none' : fromSettings ? 'settings' : 'env',
    mode: active?.mode ?? stored.mode,
    client_id: stored.clientId,
    secret_set: stored.secretEnc !== null,
    env_set: ctx.config.paypal !== null,
  };
}
