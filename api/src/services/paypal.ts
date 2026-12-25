// Thin PayPal Orders REST client. Used only when PAYPAL_CLIENT_ID + PAYPAL_SECRET are set.

import type { EnvValues } from '../config.ts';

export interface PayPalConfig {
  clientId: string;
  secret: string;
  /** live | sandbox */
  mode: 'live' | 'sandbox';
}

export interface PayPalOrderResult {
  id: string;
  status: string;
  raw: unknown;
}

export interface PayPalOrderState {
  /** The payment that counts, or null while no money has moved. */
  capture: { id: string; status: string; amount: string; currency: string } | null;
  payerEmail: string | null;
  payerId: string | null;
  raw: unknown;
}

/** PayPal answered with an error. A time-out or a broken connection is not a PayPalError. */
export class PayPalError extends Error {
  readonly status: number;
  /** PayPal's own code, for example ORDER_ALREADY_CAPTURED or INSTRUMENT_DECLINED. */
  readonly issue: string | null;

  constructor(what: string, status: number, raw: unknown) {
    const body = raw as { name?: string; details?: Array<{ issue?: string }> } | null;
    const issue = body?.details?.[0]?.issue ?? body?.name ?? null;
    super(`PayPal ${what} failed (${status}): ${issue ?? 'no code'}`);
    this.name = 'PayPalError';
    this.status = status;
    this.issue = issue;
  }
}

const TIMEOUT_MS = 20_000;

/**
 * Called once by parseConfig with the merged values (env file + environment). There is no
 * process.env default on purpose: the server keeps these values in the env file only.
 * Routes use ctx.config.paypal.
 */
export function parsePayPalConfig(env: EnvValues): PayPalConfig | null {
  const clientId = env.PAYPAL_CLIENT_ID?.trim() ?? '';
  const secret = env.PAYPAL_SECRET?.trim() ?? '';
  if (!clientId || !secret) return null;
  const mode = env.PAYPAL_MODE?.trim() === 'live' ? 'live' : 'sandbox';
  return { clientId, secret, mode };
}

function apiBase(mode: PayPalConfig['mode']): string {
  return mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

async function accessToken(cfg: PayPalConfig): Promise<string> {
  const auth = Buffer.from(`${cfg.clientId}:${cfg.secret}`).toString('base64');
  const res = await fetch(`${apiBase(cfg.mode)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new PayPalError('token', res.status, await res.json().catch(() => null));
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error('PayPal token response missing access_token');
  return json.access_token;
}

async function paypalFetch(
  cfg: PayPalConfig,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const token = await accessToken(cfg);
  return fetch(`${apiBase(cfg.mode)}${path}`, {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
}

export async function createPayPalOrder(
  cfg: PayPalConfig,
  input: { amount: string; currency: string; plan: string; returnUrl: string; cancelUrl: string },
): Promise<PayPalOrderResult> {
  const res = await paypalFetch(cfg, '/v2/checkout/orders', {
    method: 'POST',
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        {
          amount: { currency_code: input.currency, value: input.amount },
          description: `NotchOS ${input.plan}`,
          custom_id: input.plan,
        },
      ],
      application_context: {
        brand_name: 'NotchOS',
        user_action: 'PAY_NOW',
        return_url: input.returnUrl,
        cancel_url: input.cancelUrl,
      },
    }),
  });
  const raw = await res.json();
  if (!res.ok) {
    throw new Error(`PayPal create order failed (${res.status}): ${JSON.stringify(raw).slice(0, 300)}`);
  }
  const body = raw as { id?: string; status?: string };
  if (!body.id) throw new Error('PayPal create order missing id');
  return { id: body.id, status: body.status ?? 'CREATED', raw };
}

function parseOrder(raw: unknown): PayPalOrderState {
  const body = raw as {
    payer?: { email_address?: string; payer_id?: string };
    payment_source?: { paypal?: { email_address?: string; account_id?: string } };
    purchase_units?: Array<{
      payments?: {
        captures?: Array<{ id?: string; amount?: { value?: string; currency_code?: string }; status?: string }>;
      };
    }>;
  } | null;
  const captures = (body?.purchase_units?.[0]?.payments?.captures ?? []).filter((c) => c.id && c.status && c.amount?.value);
  // A declined attempt can be followed by a good one on the same order.
  const found =
    captures.find((c) => c.status === 'COMPLETED') ?? captures.find((c) => c.status === 'PENDING') ?? captures.at(-1);
  const wallet = body?.payment_source?.paypal;
  return {
    capture: found
      ? {
          id: found.id!,
          status: found.status!,
          amount: found.amount!.value!,
          currency: (found.amount!.currency_code ?? '').toUpperCase(),
        }
      : null,
    payerEmail: (body?.payer?.email_address ?? wallet?.email_address)?.trim().toLowerCase() || null,
    payerId: body?.payer?.payer_id ?? wallet?.account_id ?? null,
    raw,
  };
}

/** Take the money for an approved order. Throws PayPalError when PayPal refuses. */
export async function capturePayPalOrder(cfg: PayPalConfig, orderId: string): Promise<PayPalOrderState> {
  const res = await paypalFetch(cfg, `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: '{}',
  });
  const raw = await res.json().catch(() => null);
  if (!res.ok) throw new PayPalError('capture', res.status, raw);
  return parseOrder(raw);
}

/** Read an order. Never moves money. */
export async function getPayPalOrder(cfg: PayPalConfig, orderId: string): Promise<PayPalOrderState> {
  const res = await paypalFetch(cfg, `/v2/checkout/orders/${encodeURIComponent(orderId)}`, { method: 'GET' });
  const raw = await res.json().catch(() => null);
  if (!res.ok) throw new PayPalError('read order', res.status, raw);
  return parseOrder(raw);
}
