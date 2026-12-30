# Kosh

A polished local-first dashboard starter for a daily view of Indian bank balances, cards, spending, and mutual-fund performance.

## Run it

```bash
npm install
npm run dev
```

## Daily mail

The dashboard includes an email-preferences flow and a server-side worker at `server/daily-digest.mjs`. Schedule it for **07:30 Asia/Kolkata** (02:00 UTC) after data refresh. Set `RESEND_API_KEY`, `DIGEST_TO`, and `DIGEST_FROM` only as server secrets, then invoke the worker through an authenticated API route. The included `vercel.json` records the intended daily schedule; mail credentials and financial data are never shipped to the browser.

## Vercel deployment and bank SMS ingestion (ICICI, HDFC)

This repository includes Vercel Functions at `api/`. They are server-only and deliberately do not retain raw SMS text. `POST /api/ingest/sms` (with `X-Ingest-Token` and a JSON body `{ "sms_text": "..." }`) accepts ICICI and HDFC alerts and detects the bank from the message. `/api/ingest/icici-sms` is kept as an alias for the original Shortcut. The parser (`lib/sms-parser.js`) rejects OTP/PIN/password messages, requires a debit/credit alert format, deduplicates alerts (the same message is stored once, even when the Shortcut sends it twice at the same moment), and stores a minimised record (bank, direction, amount, account last digits, merchant, available balance when the SMS includes it).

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

### Portfolio (mutual funds and stocks)

No paid APIs. Holdings update themselves from CDSL's emails.

- **Demat holdings (automatic).** CDSL emails you "Transactions In Your Demat Account" whenever units or shares are credited or debited. That covers mutual funds bought on Groww (they're held in demat), shares and ETFs. A Google Apps Script in your own Gmail forwards each one to `POST /api/ingest/cdsl`. The server keeps a ledger of every transaction (`dhan:demat:ledger`, stored once even if an email repeats) and adds them up per ISIN.
- **Fund cost.** CDSL's email has no price. Each fund purchase is valued at the NAV it was allotted at, the last NAV before the credit date (from [mfapi.in](https://www.mfapi.in/), which mirrors AMFI), plus 0.005% stamp duty. On real Groww SIPs this matches the amount debited to the rupee. Share and ETF buy prices aren't in the email, so add an average price with **Set holding** if you want gains for them.
- **Prices.** Fund NAVs come from AMFI's free [NAVAll.txt](https://portal.amfiindia.com/spages/NAVAll.txt), which also provides the fund names and categories. Shares and ETFs use the BSE bhavcopy, with NSE as a fallback. Prices refresh at most every 3 hours when the dashboard loads, and again before the 07:30 email.
- **Monthly CDSL CAS (automatic).** The same Gmail script sends CDSL's monthly Consolidated Account Statement to the dashboard (below). Its holdings are taken as the truth on its "as on" date; CDSL emails dated after it apply on top. That fills in holdings bought before your email history and anything an email missed.
- **Gaps.** You can also set a holding by hand with **Set holding** (`dhan:demat:overrides`). It counts as the truth at the moment you save it; later CDSL transactions apply on top, and a newer CAS takes over from it.
- **Funds outside demat** (bought directly from an AMC, for example) can come from a CAMS+KFintech CAS upload (`POST /api/cas`, Python/[casparser](https://github.com/codereverser/casparser)). The PDF and its password are never stored.

#### Automatic demat sync from Gmail (one-time setup)

1. Open [script.google.com](https://script.google.com) with the Gmail account that receives the CDSL emails → **New project**. Paste in [`scripts/gmail-cdsl-sync.gs`](scripts/gmail-cdsl-sync.gs), replacing the sample code.
2. **Project Settings** (gear icon) → **Script properties** → add:
   - `DHAN_URL`: your dashboard URL, e.g. `https://finance-dashboard-one-sigma-52.vercel.app`
   - `DHAN_TOKEN`: the same value as `INGEST_TOKEN` in Vercel (the one the iPhone Shortcuts use)
3. Back in the editor, pick `setup` in the function list → **Run** → approve the permissions. Google will warn that the app isn't verified, because it's your own script: **Advanced** → **Go to … (unsafe)**. It asks to read Gmail and to connect to an external service (your dashboard).
4. `setup` sends your past CDSL emails, 60 per run, and schedules `syncAll` every hour (it also imports bank statements, below). A large backlog finishes over the next few hourly runs. **Executions** in the left sidebar shows each run's log. The dashboard's portfolio panel shows when it last checked.

When you update the script, paste the new version over the old one and run `setup` again. CDSL "Pledge" / "Unpledge" emails (a broker pledging units as margin) are recognised and skipped: pledged units stay yours. `showUnreadable` lists any CDSL email the dashboard can't read.

The script only searches `from:services@cdslindia.co.in subject:"Transactions In Your Demat Account"` and only talks to your dashboard. The server keeps the transaction rows (ISIN, name, units, credit/debit, time) and discards the rest of the email.

#### Monthly CDSL CAS: syncing holdings with the statement

CDSL emails a Consolidated Account Statement (CAS) PDF each month you have transactions. It lists every demat account under your PAN (CDSL and NSDL, any broker) with the units held on the last day of the month. The Gmail script sends these PDFs to `POST /api/ingest/statement`, which reads the "Holding Statement" tables and keeps, per CAS date (`dhan:demat:cas`): the depository and broker name, and each holding's ISIN, name, units, price and value. No BO ID, PAN, name or address.

Setup:

1. In Vercel (Production), add `STATEMENT_PASSWORD_CAS` = your PAN in capitals (the CAS PDF's password), then redeploy.
2. Paste the latest script into Apps Script and run `setup`. It sends CAS emails from the last year, then each new one. If the log never mentions a CAS, run `listCasEmails`: it shows what the search finds. If it finds nothing, set a script property `CAS_QUERY` to a Gmail search that matches your CAS email (e.g. `from:<sender> has:attachment filename:pdf`), then run `resetCas` and `syncAll`.

How it's combined:

- **Units:** for each ISIN, the newest of (the latest CAS, as on its date; a **Set holding** you saved) is the starting point, and CDSL emails after it apply on top. An ISIN missing from a CAS that read cleanly counts as 0 on its date.
- **Cost:** kept from the emails when they add up to the same units on the CAS date; otherwise unknown until you enter an average price with **Set holding**.
- **CAS check** in the portfolio panel lists each ISIN where your CDSL emails and the CAS disagree (emails vs CAS units). The CAS figure is the one used.
- Mutual fund folios held outside demat aren't read from the CDSL CAS; use the CAMS+KFintech upload for those.

### Credit cards (SBI Card, Axis, ICICI): email alerts

SBI Card ("Transaction Alert for SBI … Card"), Axis Bank ("INR … spent on credit card no. XX…"), ICICI ("Transaction alert for your ICICI Bank Credit Card") and RBL ("Alert: Your RBL Bank Credit Card has just been swiped") email every card spend. The Gmail script sends each one to `POST /api/ingest/sms` as `{ email_text, received_at }` (the Shortcut's `{ sms_text }` is unchanged). The server keeps only the amount, the card's last 4 digits, the merchant and the time (plus, for Axis and ICICI, the available and total limit the alert reports, and for RBL the available limit); the email itself is discarded. RBL's alert gives the date but no time, so the spend is timed by when the email arrived.

- Card spends count as spending. The monthly total on the dashboard and in the daily email is split into bank accounts and credit cards (with each card's share).
- Paying a card bill from any bank account (a debit to SBI Card, an Axis or ICICI credit card, CRED or a "credit card bill" payment) is not spending, so purchases aren't counted twice. It still lowers the bank balance, is marked "card bill" in the activity list, and is netted against what you owe on that card.
- Only spend alerts are read; payment-received and other card emails are skipped.
- **What you owe** (each card's balance in **Balances**): every card spend adds to it and every bill payment takes it down, never below zero (a payment for spends from before the alerts started just clears it). An Axis or ICICI alert reports the available limit, which resets it to the exact figure (total limit − available) as of that alert. An RBL alert reports only the available limit, so it does the same once `CARD_LIMITS` has RBL's total limit. A monthly statement email, from SBI Card ("Your SBI Card … Monthly Statement") or ICICI ("ICICI Bank Credit Card Statement for the period …"), resets it to the statement's total amount due as of the statement date (ICICI: the period's end; SBI: from the email, else the day before it arrived); spends and payments after that are netted on top. Axis and RBL don't send a statement email Kosh can read, so for those cards it reads Google Pay's "New bill from Axis Bank Credit Card" notice instead (bill amount and due date, as of when the email arrived; a reminder for the same bill is ignored). That needs the card's bill to be linked in Google Pay. A bill paid through a payments app names the app (for example "Google India Digital"), not the card, so Kosh recognises it by its amount: a bank payment of exactly a statement's total due, made after that statement and before the card's next one, is that card's bill payment and isn't counted as spending. A part payment made that way can't be told apart and counts as spending. Only the amounts due and the due date are kept; the PDF isn't read. A CRED payment goes to the only card with a balance, or to the card whose balance it equals; otherwise it's shown as unmatched. Until a card has a bill payment or a limit-reporting alert, what you owe is shown as unknown.
- **Credit limits:** add `CARD_LIMITS` in Vercel (Production), e.g. `SBI=100000, AXIS=250000, ICICI=200000, RBL=150000`, then redeploy (Axis and ICICI alerts also report their limit; RBL's don't). Each limit is shared by all of that issuer's cards; available = limit − what you owe.

Setup: paste the latest script and run `setup` in each Gmail account that receives card alerts. Card alerts are sent by every copy, including ones with `STATEMENTS_ONLY` = `yes`, so for an account that only gets card alerts (e.g. Axis's), create a copy with `DHAN_URL`, `DHAN_TOKEN` and `STATEMENTS_ONLY` = `yes`. The first run sends the last 6 months of alerts, then each new one. `listCardEmails` shows what the search finds and `showCardText` / `showCardStatementText` the text the dashboard reads from the newest alert / card statement email; running `resetCards` then `syncAll` re-sends alerts, which fills in an Axis limit that wasn't read the first time and picks up alerts from a card added to the search; if your bank's emails look different, set `CARD_QUERY` (Script properties); a new alert format also needs a pattern in `lib/card-alerts.js`.

### The transaction list: search and filters

The **Transactions** panel opens with the newest 25 payments. Type in the search box, pick a filter or tap **Show more** and it becomes the full list: every payment Kosh counts (SMS, card alerts, statement rows, ones you added by hand), newest first, 50 at a time (`lib/list.js`, `POST /api/dashboard { action: "transactions" }`).

- **Search** matches words in the name, the bank, your note or a tag, or an amount in rupees ("blinkit", "595", "uber 248").
- **Filters:** month, category (or card bill payments), account or card, money in or out, and a tag once you have used one. They combine.
- **The line above the list** gives how many matched and their totals: money out (and how much of it counts as spending) and money in. It covers everything that matched, not only the rows loaded.
- **Category tags and remove links work in the list** as they do in the newest 25, and your filters stay in place afterwards.
- **Export as CSV** downloads everything the search and filters match (all payments when there are none) as a spreadsheet file: date, time, name, money out, money in, category, whether it counts as spending, account, where it came from, note and tags (`{ action: "export" }`). A name that would start a spreadsheet formula is written as plain text.

### Notes and tags on a payment

Tap a payment's name in the Transactions list to give it a **note** (up to 140 characters) and **tags** (up to six, separated by commas). They work on any payment: SMS, card alerts, statement rows and ones you added by hand (`lib/notes.js`, hash `dhan:tx:notes` keyed by payment id).

- **Tags are tidied as you save:** lower case, words joined with a hyphen (`Goa trip` becomes `goa-trip`). Tags you have used before are offered as one-tap chips.
- **Finding them:** a tag on a row narrows the list to that tag, the tag filter does the same, and the search box matches note text.
- **They follow the payment:** editing a hand-added payment keeps them, and when its SMS takes its place they move to the SMS. Removing the payment removes them.
- **They stay in Kosh:** notes and tags are never part of what is sent to Gemini.

### Adding a transaction by hand

**+ Add transaction** in the Transactions panel is for cash, or a payment whose SMS or card alert never reached Kosh (`lib/manual.js`). It asks for money out or in, the amount, who it was to or from, the date, where it was paid from (Cash, or an account or card Kosh already knows) and, for money out, a category.

- **Counted like any other payment** in spending, categories, budgets, the charts and the answers. It is stored with the SMS ones (`dhan:transactions`, source `manual`).
- **Editable and removable:** hand-added payments show "added by you" with **edit** and **remove** links. Edit opens the same form to correct the amount, name, date, account or direction; the payment keeps its note and tags, and the same double-counting check applies. Ones with an earlier date are listed under **Added by you** below the recent list.
- **Category:** the one you pick applies to that payment only. When adding, a category you set for the merchant (by tapping a tag) still wins; a category you change while editing is filed for that payment alone and wins over the merchant's.
- **From WhatsApp or Ask Kosh:** send “spent 250 cash on chai”, “paid 1,200 to the tailor from hdfc yesterday” or “got 500 from a friend”. It is cash unless you name a bank or card Kosh knows. The reply says what was saved and how it was filed, and “undo” removes the last one added this way within a day. Gemini reads the message; without it, the plain form “spent/paid/got <amount> …” still works, as cash.
- **Bank statements:** a statement is the truth for its account and period, so a hand-added payment from that account on a date a statement covers is refused (add it as cash if it was cash). If a statement arrives later and has no matching row, the payment is marked "not counted".
- **Not counted twice:** adding a payment Kosh seems to have already (same account, direction and amount within a day) is refused unless you tick **Add it anyway**. And when the SMS or card alert for a hand-added payment arrives later (same account and amount, within two days), the alert takes its place and keeps the category you picked. Cash has no alerts, so only an identical entry sent again within two minutes is refused.

### Cash in hand

**Set cash in hand** under My accounts takes the cash you have right now (`lib/wealth.js`, key `dhan:cash`). From that moment Kosh keeps the figure current and counts it in your net worth:

- **Cash payments you add** after that take from it, and cash you record as received adds to it.
- **Cash taken out of the bank** after that (an alert naming an ATM or a cash withdrawal) adds to it, and is filed under Self transfers instead of spending, so the cash you then spend is not counted twice. Withdrawals from before you set the balance stay as they were.
- **A cash payment dated before you counted** does not change the balance: the count already reflects it.
- **Recount cash** any time to correct it; **Stop keeping it** goes back to no balance, and withdrawals are filed as before.

HDFC-style ATM alerts ("Rs.2000 withdrawn from HDFC Bank Card x1234 at ATM ...") are now read as a debit named "ATM withdrawal". Other banks' withdrawal alerts are recognised only if the name Kosh reads from them mentions ATM or a cash withdrawal.

### Other assets

**+ Add asset** in the Other assets panel is for anything Kosh can't see in your alerts: a fixed deposit, gold, property, a vehicle, savings kept elsewhere. Each has a name, a type, what it is worth and the date that value is as on (`dhan:assets`). It counts in your net worth at that value until you edit it; Kosh does not add interest or track prices, and flags a value more than three months old. Open questions sent to Gemini see only each asset's type and value, not the name you gave it.

### Goals

**+ Add goal** in the Goals panel names something you are saving towards: an amount, an optional date to reach it by, and where its progress is counted from (`lib/goals.js`, stored in `dhan:goals`).

- **Money I set aside myself:** you say how much is put by so far, and **Add money** on the goal records more going in (or some coming out). It only updates the goal: no money moves and no transaction is added.
- **My bank balance, my investments or my net worth:** Kosh follows the figure it already has, so there is nothing to update. Bank balance leaves cash in hand out. Goals that follow the same figure each count all of it, and the panel says so.
- **What each goal shows:** how much is there against the target, the percentage, what is left, and with a date, the amount a month that reaches it in time (a part month counts as one). A goal past its date and still short is marked.
- **Goals don't change your net worth:** they are a way of looking at money that is already counted.
- **From WhatsApp or Ask Kosh:** send "goals" or ask how they are going. Open questions sent to Gemini see each goal's target, progress and date, not the name you gave it.

### Spending categories

Every payment gets a category (Food & dining, Groceries, Travel, Bills, Rent & home, Shopping, Subscriptions, Health, Entertainment, Transfers, Other). **Transfers** (money sent to people) count as spending. **Investments** (Groww, mutual funds, brokers) and **Self transfers** are kept apart and not counted as spending; card bill payments never are. A Self transfer is money that only moved: a debit matched by the same amount arriving in another of your accounts within two days, a transfer the bank marks as SELF or own account, or cash taken out while you keep a cash balance. If a transfer to your own account elsewhere is counted as spending (Kosh can't see the other account), pick Self transfers for it.

- **Rules first:** common Indian merchants are recognised by name (`lib/categories.js`).
- **Your fixes win:** tap a payment's category tag to change it. The choice applies to every payment to that merchant, past and future; "Use automatic" undoes it. From the Transactions list you can switch the box to **Only this payment**, which files just that one (stored by payment id in `dhan:categories:tx`) and wins over the merchant's category. Choices are stored per merchant name in `dhan:categories:overrides`.
- **AI for the rest (optional, free):** create a key at aistudio.google.com/apikey (no billing needed), add it as `GEMINI_API_KEY` in Vercel (Production) and redeploy. When the dashboard sees merchants the rules don't know, it asks Gemini (`gemini-3.5-flash-lite`, Interactions API, `store: false`) in the background, up to 60 per request, and caches each answer, so a merchant is only asked about once. Only the merchant name is sent (long digit runs removed): no amounts, dates or account details. On the free tier Google may use what's sent to improve its products, and names of people you pay are among those names. Without the key, unknown merchants stay in Other until you tap them. If a call fails or hits the free-tier limit, the AI pauses for 15 minutes (an hour for a bad key).

### More with Gemini (same free key)

All of these use the `GEMINI_API_KEY` above and switch off cleanly without it. Free-tier requests may be used by Google to improve its products, so each sends as little as it can (`lib/gemini.js`). The exception is the figures digest that Ask Kosh and the WhatsApp bot send for open questions (below, under *Asking it questions*), which `ASK_SHARE_FIGURES=off` switches off.

- **Ask Kosh** (box at the top of the dashboard): ask in your own words, like "How much did I spend on Uber in October?", "best performing fund" or "can I afford a 2 lakh trip in March?". It answers exactly as the WhatsApp bot does (the steps under *Asking it questions* below; `lib/bot.js`, `lib/ask.js`, `POST /api/dashboard {action:"ask"}`): Gemini reads the question (and only the question) to decide what is being asked, Kosh works out the answer from its own figures, and the figures digest goes to Gemini only for open questions about your money. A payments lookup runs on the server against your own transactions and is drawn as figures and bars; other answers appear as text.
- **SMS the parser can't read** (`lib/sms-ai.js`): when `/api/ingest/sms` gets a bank SMS in a wording it doesn't know, or from another bank, Gemini reads it with account numbers, references and phone numbers masked (amounts kept). The result is kept only if its amount is one written in the SMS; OTPs, promotions, card SMS and shop messages are never sent. A prepaid wallet's own SMS (a ticketing app's wallet, Paytm, FASTag, a gift card) is turned away too: a top-up is your own money moving, already recorded by the bank's alert, and not an account. These rows show "✦ read by AI" in Transactions. Other banks still need their own iPhone Message automation pointing at the same URL.
- **Monthly recap** (daily email on the 1st): last month's total and biggest category changes, plus 2–3 sentences from Gemini written from category totals only (no merchants, dates or accounts). Cached per month in `dhan:recap:<YYYY-MM>`. Add `?recap=1` to a manual digest run to see it on another day.

### Fund scan

Below the portfolio (`GET /api/portfolio?scan=1`, `lib/scan.js`), for mutual funds only, from public NAV histories at mfapi.in (cached in Redis for 12 hours):
- **Growth**: your funds' value against what you put in, from the dated purchases in your CDSL emails. Funds without a full purchase history are left out of the chart and named.
- **vs Benchmark**: the same amounts on the same dates put into an index instead (Nifty 50, 100, 500, Midcap 150, Smallcap 250, Nasdaq 100), with XIRR for both when nothing was sold.
- **Fund performance**: each fund's 1/3/5-year CAGR against the index for its category (small cap → Smallcap 250, mid cap → Midcap 150, large cap → Nifty 100, flexi/multi/others → Nifty 500, Nasdaq funds → Nasdaq 100); within ±1 point a year counts as in line.
- **Asset allocation and market cap** by each fund's SEBI category.

Benchmarks are index funds (direct plans), so they include a small fund cost. Sector and stock look-through is not included: no free source publishes fund holdings.

### Tax view of your funds

Below the fund scan (`GET /api/portfolio?tax=1`, `lib/tax.js`), for funds in your demat account, from the CDSL email ledger and public NAVs. No AI.
- **If you sold today**: gains split into long-term and short-term. Units are matched first in, first out, each purchase dated on its NAV date.
- **This financial year** (April to March): gains already booked from sales, and how much of the ₹1.25 lakh yearly tax-free limit on long-term equity gains they've used. A sale is valued at the NAV of the day before its CDSL debit; a transfer out of the demat account looks like a sale.
- **Turning long-term in the next 90 days**, per purchase.
- **ELSS**: invested this financial year, value still in the 3-year lock-in, and the next unlock.

Rules used: equity funds (including ELSS, arbitrage and equity index funds) are long-term after 12 months, 12.5% above ₹1.25 lakh a year, 20% short-term; international, gold and silver and most hybrid funds after 24 months at 12.5%, short-term at your slab rate; debt funds at your slab rate however long you hold them. Balanced-advantage and multi-asset funds are marked "?" because their treatment depends on their equity share. Funds whose emails don't cover every purchase (units bought before your email history, or a cost that isn't known) are listed and left out. Shares and ETFs have no cost in the CDSL emails, so they aren't included. Figures, not tax advice.

### Subscriptions and alerts

In the side column (`lib/alerts.js`, part of `GET /api/dashboard`), worked out from your own transactions. No AI.
- **Subscriptions**: the same merchant charged (nearly) the same amount every month, quarter or year, still active, with the next expected date and a monthly total. Two charges are enough when nothing else was paid to that merchant in between; food, groceries, travel, shopping, health and transfers need three. SIPs and card bill payments never count. A charge on schedule at a new amount is a price change.
- **Alerts** (last 45 days): a new repeating charge, a price rise, the same charge twice within 10 minutes (same merchant, amount and account; ₹100 and up; SMS only, since statements have no time of day), and a payment at least 3× and ₹1,000 more than the usual for a merchant you've paid 4+ times in the past year.
- The daily email lists alerts from the last 24 hours under "Worth a look".
- ✕ hides an alert, or marks a repeating charge as not a subscription (`POST /api/dashboard {action:"hide", id}`; kept in `dhan:watch:hidden`). "Show again" brings everything back.

### Weekly summary on WhatsApp

On Monday morning the daily run (`api/daily-digest.js`, 07:30 IST) also sends last week's summary through the Kosh bot (`lib/weekly.js`): spending from Monday to Sunday against the week before, the top three categories, the biggest payment, money in, and what was kept apart from spending. It is sent once a week.

- **Delivery** (`lib/whatsapp.js`): a normal message if you wrote to the bot in the last 24 hours; otherwise it waits and arrives ahead of the bot's next reply to you.
- **To get it straight away every Monday,** create a second message template in WhatsApp Manager with one variable in the middle of its body, for example `Here is your Kosh weekly summary. {{1}} Open your Kosh dashboard for details.`, wait for approval, and set `WHATSAPP_WEEKLY_TEMPLATE` to its name (and `WHATSAPP_WEEKLY_TEMPLATE_LANG` if its language code differs from the alert template's). The summary never uses `WHATSAPP_ALERT_TEMPLATE`: that template's wording is about international funds.
- **On request:** send the bot "weekly summary", or ask the same in Ask Kosh.
- **Checking it:** `/api/daily-digest?weekly=preview` (with the cron secret) returns the text without sending; `?weekly=1` sends it on any day.

### EPF (provident fund) and the Kosh WhatsApp bot

EPFO's WhatsApp bot is the only place your EPF data comes from, and it asks for an OTP every time, so asking it stays manual. Everything after that is automatic: **forward the passbook PDF it sends you to Kosh's own WhatsApp bot**, and Kosh reads it and replies with what it saved.

1. In WhatsApp, open the EPFO chat, check your balance (OTP), pick a Member ID and tap **Download Passbook**.
2. Forward the PDF to the Kosh bot. With several Member IDs (one per employer), do each.

The passbook gives Kosh the balance (your share, your employer's share, pension), every monthly contribution, and each financial year's totals, interest and withdrawals. Kosh saves those amounts and dates, the employer's name and the last 4 digits of the Member ID (`dhan:epf`, `dhan:epf:history`, `dhan:epf:passbook`). Your full Member ID, name, date of birth, UAN and wages aren't kept. The PDF is read in memory and discarded.

The bot also takes a forwarded **"Your EPF Balance"** message (balance only), and the same **bank statement and CDSL CAS PDFs** the Gmail script sends. Without the bot, copy the "Your EPF Balance" message and paste it under **Update EPF** on the dashboard.

**Asking it questions.** Ask in your own words. The bot and Ask Kosh on the dashboard answer the same way (`lib/bot.js`), and Gemini, not keywords, decides what a question is really asking (needs `GEMINI_API_KEY`).

1. *Every question goes to Gemini first* (`route` in `lib/ask.js`), with only the question and today's date. It picks one of:
   - a ready answer, worked out by Kosh from its own figures: net worth, balance, income, spending this month or today, top merchants, recent payments, what's due, credit cards, subscriptions, budgets, savings rate, emergency fund, invested, loan, PPF, EPF, portfolio, each holding, best or worst holding, allocation, capital gains, international funds, ETF premiums, unusual payments;
   - a lookup on your payments ("food last month"), which runs on the server;
   - a short general answer of its own for questions that need none of your data ("what is XIRR?"), which is marked as Gemini's and not from your figures;
   - a payment to record ("spent 250 on chai") or "undo", which Kosh saves or removes itself (see *Adding a transaction by hand*);
   - a question that needs your figures as a whole (step 2).
2. *Open questions about your money* ("what will my net worth be in 10 years if I keep saving at this pace?", "can I afford a 2 lakh trip in March?") go to Gemini a second time **with a digest of your figures** (`digestOf` in `lib/bot.js`), and the reply is marked as worked out by Gemini. The digest holds this month's spending by category, up to 12 months of money in / spent / invested, bank balances by bank, card dues and limits, loans, PPF, EPF, net worth, budgets, subscriptions, what's due, and each holding's name, value, cost and return. It leaves out account and card numbers, who pays your salary, and anyone you pay who isn't filed as a business (transfers, rent and unsorted payees appear as amounts only). Google's free tier may use this to improve its products. To keep your figures out of Gemini, set `ASK_SHARE_FIGURES=off` in Vercel; such questions then get the nearest ready answer. A projection is arithmetic on your own pace, with any growth rate stated as an assumption; it is not a forecast.
3. *Keywords are only the fallback,* for when Gemini is off, over its free limit, failing or can't place the question. A short plain question that names a ready answer ("net worth", "best fund") still gets it; anything else gets the nearest one, marked as a guess. `help` lists what to ask.

The rankings and lists are reports on what you hold, not suggestions; asked what to buy or sell, the bot says it can't advise.

The dashboard shows your total across PF accounts, the split, how much it moved since your previous check, and per account the employer, the latest contribution (Active if within 45 days of the check) and the last year's interest. ✕ forgets an account.

**Setting up the bot (once, about 20 minutes).** It uses Meta's official WhatsApp Cloud API with Meta's free test number as the bot. Messages you send it are free.

1. **Meta app:** at developers.facebook.com, choose **My Apps → Create App**, pick the WhatsApp use case ("Connect with customers through WhatsApp"), and create or choose a business portfolio.
2. **Test number:** in the app, open **WhatsApp → API Setup**. Meta gives you a test "From" number; copy its **Phone number ID**. Under **To**, add your own WhatsApp number and confirm it with the code Meta sends.
3. **Permanent token:** in business.facebook.com, go to **Settings → Users → System users → Add** (Admin). Then **Assign assets**: your app (full control) and your WhatsApp account (full control). Then **Generate new token** for the app, with expiry **Never** and permissions `whatsapp_business_messaging` and `whatsapp_business_management`. Copy the token.
4. **App secret:** in the app, open **App settings → Basic → App secret** and copy it.
5. **Vercel → Settings → Environment Variables** (Production), then redeploy:
   - `WHATSAPP_TOKEN`: the permanent token
   - `WHATSAPP_APP_SECRET`: the app secret. Every webhook is signed with it, and unsigned calls are refused.
   - `WHATSAPP_PHONE_NUMBER_ID`: the test number's Phone number ID
   - `WHATSAPP_VERIFY_TOKEN`: any long random value you make up, entered again in the next step
   - `WHATSAPP_ALLOWED_FROM`: your WhatsApp number with country code, digits only (e.g. `9198xxxxxxxx`). Messages from any other number are ignored.
   - `STATEMENT_PASSWORD_EPF`: your date of birth as DDMMYYYY, which opens the passbook PDF
6. **Webhook:** in the app, open **WhatsApp → Configuration → Webhook → Edit**. Callback URL: `https://YOUR-DOMAIN/api/ingest/statement?whatsapp=1`. Verify token: your `WHATSAPP_VERIFY_TOKEN`. Click **Verify and save**, then under **Webhook fields** subscribe to **messages**.
7. From your phone, send "hi" to the test number and save the contact as "Kosh". It answers with what it accepts. Now forward a passbook.

If the bot doesn't answer: check that all six variables are set for Production and that you redeployed after adding them, that your number is listed under **To** in API Setup, and that **messages** is subscribed. Meta needs a 200 reply, so the bot reports problems (such as a wrong PDF password) as a WhatsApp reply rather than an error.

### International funds open for investing

Indian funds share an industry-wide limit on money held abroad, so fund houses stop and restart purchases. The **International funds** panel lists which overseas funds accept a lumpsum or a SIP today and the largest purchase each takes, from Kuvera's public fund data (unofficial; confirm in your app before investing). It is re-checked when it is over six hours old and every morning by the daily mail's cron, and it remembers the day a fund opened or closed.

- **Watchlist:** star a fund to keep it at the top. Once you star any, alerts are only about starred funds.
- **Alerts:** when a fund opens or closes, the next morning's email lists it and the WhatsApp bot tells you. WhatsApp only delivers a bot's own message within 24 hours of your last message to it, so outside that the alert waits and arrives with the bot's next reply (ask it "international funds" any time). To get it straight away instead, create a message template in WhatsApp Manager (Meta files this wording under Marketing and rejects it as Utility) with one variable in the middle of its body (for example `Kosh update on your international funds: {{1}} Open your Kosh dashboard for details.`; WhatsApp rejects a body that starts or ends with the variable), wait for approval, and set `WHATSAPP_ALERT_TEMPLATE` to its name (and `WHATSAPP_ALERT_TEMPLATE_LANG` to its language code if that isn't `en`, for example `en_US`).
- **ETFs:** overseas ETFs can be bought on the exchange even when funds are closed, often above what their holdings are worth. Each one's NSE closing price is shown against its latest AMFI NAV. The NAV is usually a day older than the price, so a point or two either way is normal.

### Bank statements (ICICI, HDFC): checking the SMS

SMS alerts are the daily source, but some transactions never send one and some SMS are misread. The monthly e-statements fix that. The same Gmail script finds the ICICI "ICICI Bank Statement from …" and HDFC "HDFC Bank Combined Email Statement …" emails and sends their PDF attachments to `POST /api/ingest/statement` (Python, pdfminer). The PDFs travel still locked; the server opens them with passwords kept only in Vercel, reads each savings account's rows and discards the PDF. It stores, per account and month (`dhan:statements`): the last 4 digits, the period, opening and closing balance, and each row's date, debit/credit, amount, running balance and the payee's name. No account numbers, UPI IDs, references or addresses.

Setup:

1. In Vercel **Settings → Environment Variables** (Production), add the statement PDF passwords, then redeploy:
   - `STATEMENT_PASSWORD_ICICI`: ICICI's format, as their email shows it: the first 4 letters of your name in lower case + the day and month of your birth date (DDMM).
   - `STATEMENT_PASSWORD_HDFC`: the password HDFC's statement email asks for.
   Any variable starting with `STATEMENT_PASSWORD` is tried, so you can add more.
2. Paste the latest `scripts/gmail-cdsl-sync.gs` into Apps Script and run `setup`. Past statements are imported 6 emails per run. The log lists each statement imported and any PDF still locked; after fixing a password, run `resetStatements` and then `syncAll`.
3. **Statements in a different Gmail account** (e.g. HDFC's go to another address): sign in to script.google.com with that account, create a second project with the same script and the same `DHAN_URL` and `DHAN_TOKEN`, add a third script property `STATEMENTS_ONLY` = `yes`, and run `setup` there too. That copy imports only the statements, so the dashboard's "CDSL checked" time still reflects the main copy.

How the two are combined:

- **Within a statement's period, the statement counts.** Each statement row is matched to an SMS of the same account, direction and amount within 2 days. Rows without an SMS are added to your totals (marked "from statement"); SMS without a row are left out of totals.
- **Before your first SMS for an account,** statement rows are imported as history, not reported as differences.
- **Balances** use the statement's closing balance as of its last day, then apply every SMS after it. A newer SMS balance ("Avl bal") takes over from the statement; an older one never overrides it.
- **Statement check** on the dashboard lists, per statement: transactions with no SMS, SMS not on the statement, and SMS balances that differ from the statement's running balance. The daily email mentions an account when its latest statement has differences.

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
