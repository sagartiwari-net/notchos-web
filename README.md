# NotchOS web

Marketing site, license API, and admin UI.

| Package | Role |
|---|---|
| `site/` | Astro static marketing + download |
| `api/` | Fastify license / trial API + CLI |
| `admin/` | Support panel (mock until phase W2) |
| `db/migrations/` | MariaDB schema |
| `deploy/` | aaPanel / nginx / systemd for `notch.sagartiwari.net` |

## Temporary public host

See **[deploy/SERVER.md](deploy/SERVER.md)** for step-by-step commands on aaPanel.

- Site: `https://notch.sagartiwari.net/`
- API: `https://notch.sagartiwari.net/v1/`
- DMG (always latest): `https://notch.sagartiwari.net/downloads/NotchOS.dmg`
- Admin: `https://notch.sagartiwari.net/admin/` (mock — use `api` CLI for real licenses)

## Payments (PayPal)

Checkout is off until PayPal credentials exist: the pricing page shows "Checkout opens soon" and the free
trial keeps working. To turn it on, sign in to the admin panel, open **Settings > PayPal**, paste the Client ID
and Secret of a REST app from developer.paypal.com (Apps & Credentials), choose Sandbox or Live, and save. It
takes effect at once, no restart. The same page shows whether checkout is on and in which mode. The env file
(`PAYPAL_CLIENT_ID`, `PAYPAL_SECRET`, `PAYPAL_MODE`) works too; see `api/.env.example`.

Not built yet: automatic monthly renewal, and ending a license when PayPal reports a refund.

## Local development

See `api/README.md`. Typical ports: API `4310`, admin `4311`, site `4312`, stable API `4320`.
