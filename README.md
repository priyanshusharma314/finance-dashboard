# Dhan Daily

A polished local-first dashboard starter for a daily view of Indian bank balances, cards, spending, and mutual-fund performance.

## Run it

```bash
npm install
npm run dev
```

## Daily mail

The dashboard includes an email-preferences flow and a server-side worker at `server/daily-digest.mjs`. Schedule it for **07:30 Asia/Kolkata** (02:00 UTC) after data refresh. Set `RESEND_API_KEY`, `DIGEST_TO`, and `DIGEST_FROM` only as server secrets, then invoke the worker through an authenticated API route. The included `vercel.json` records the intended daily schedule; mail credentials and financial data are never shipped to the browser.

## Vercel deployment and bank SMS ingestion (ICICI, HDFC)

This repository includes Vercel Functions at `api/`. They are server-only and deliberately do not retain raw SMS text. `POST /api/ingest/sms` (with `X-Ingest-Token` and a JSON body `{ "sms_text": "..." }`) accepts ICICI and HDFC alerts and detects the bank from the message. `/api/ingest/icici-sms` is kept as an alias for the original Shortcut. The parser (`lib/sms-parser.js`) rejects OTP/PIN/password messages, requires a debit/credit alert format, deduplicates alerts, and stores a minimised record (bank, direction, amount, account last digits, merchant, available balance when the SMS includes it).

HDFC "PAYMENT ALERT! … deducted … UMRN" mandate notices are ignored on purpose: each one repeats an "INR X debited … Info: ACH D-" alert for the same money, so counting both would double spending.

### One-time deployment checklist

1. Install **Upstash Redis** from the Vercel Marketplace and connect it to this project. This injects `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
2. In Vercel **Project → Settings → Environment Variables**, add production-only secrets:
   - `INGEST_TOKEN` — a long random value used only by the iPhone Shortcut
   - `CRON_SECRET` — a different long random value used only by Vercel Cron
   - `RESEND_API_KEY`, `DIGEST_FROM`, `DIGEST_TO` — required for daily email
3. Deploy, then open `/api/health` at your deployed domain. It must return `{ "ok": true }`.
4. In the iPhone Shortcut, use `https://YOUR-DOMAIN/api/ingest/sms` and set the `X-Ingest-Token` request header to the exact `INGEST_TOKEN` value.
5. Create one Message automation per phrase so only transaction SMS leave the phone (never OTPs): ICICI — `debited`, `credited`; HDFC — `Sent Rs`, `debited from HDFC Bank`, `credited to HDFC Bank`.

### Dashboard login

The dashboard shows real data only after sign-in. Add two more environment variables in Vercel (Production), then redeploy:

- `DASHBOARD_PASSWORD` — at least 12 characters; a fresh passphrase, not one used anywhere else
- `SESSION_SECRET` — at least 32 random characters (`openssl rand -hex 32`); signs the login cookie

A successful sign-in sets an HttpOnly, Secure, SameSite=Strict cookie valid for 30 days. Wrong passwords are limited to 5 per IP per 15 minutes and 30 overall per hour. To sign out every device, change `SESSION_SECRET` and redeploy.

`GET /api/dashboard` returns the summary (IST month, per-account latest balance, daily spend, top merchants, recent transactions) and answers 401 without a valid session. The same summary feeds the daily email.

Never put Upstash, Resend, or cron credentials inside the iPhone Shortcut or browser code. After changing a Vercel environment variable, redeploy before testing.

## Safe integration architecture

The dashboard shows only what the SMS alerts provide; mutual funds and credit cards are not connected yet. It does **not** collect bank passwords, PINs, card CVVs, or OTPs.

1. **Banks and credit cards:** Use a regulated, consent-based Account Aggregator (AA) relationship through an authorised Financial Information User / provider partner. A production backend should store only encrypted, scoped consent/session references, normalize returned data, and refresh on the consent schedule. The RBI AA direction explicitly prohibits AAs from requesting or storing customer credentials.
2. **Mutual funds:** Start with a user-exported MFCentral consolidated account statement (CAS), or the CAMS/KFintech CAS facility. Normalize folio, scheme, units, NAV, and transaction rows in the backend. MFCentral is a collaborative service from CAMS and KFintech and provides portfolio/CAS access across folios.
3. **Fallback imports:** support CSV/OFX/PDF-to-reviewed-CSV imports from banks/cards; never automate consumer login pages.
4. **Daily email:** a scheduled server job runs after data refresh, renders an HTML digest, and sends it via an email provider (Resend, Postmark, SES, or Gmail OAuth). Keep SMTP/API keys only in the server’s secret manager.

## Suggested production stack

| Layer | Suggested implementation |
|---|---|
| Dashboard | This Vite UI, or move it to Next.js when authentication is added |
| API & jobs | Next.js route handlers / Cloud Run + a daily scheduler |
| Data | Postgres with row-level user isolation; encrypted connector tokens |
| Auth | Passkeys/OAuth + MFA; no financial credentials stored |
| Data adapters | `aa`, `mf-cas`, `csv-import`, each emitting one normalized ledger |
| Observability | sync audit log, stale-data flags, failure notification |

## Data model to implement next

`institution`, `account`, `balance_snapshot`, `transaction`, `holding`, `nav_snapshot`, `consent`, and `sync_run` cover the dashboard without mingling raw provider payloads with app-facing records.

## References

- [RBI Account Aggregator directions](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=10598)
- [AMFI: consolidated account statement / MFCentral](https://www.amfiindia.com/online-center/download-cas)
- [Sahamati AA FAQ](https://sahamati.org.in/faq/)
