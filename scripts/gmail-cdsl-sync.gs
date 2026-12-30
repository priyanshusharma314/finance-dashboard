/**
 * Kosh: send CDSL demat emails, monthly statements and credit card alerts from Gmail to the dashboard.
 *
 * Runs inside your own Google account (script.google.com), so no Google Cloud project, API keys or
 * third-party service is involved. It only reads:
 *   - emails from services@cdslindia.co.in with the subject "Transactions In Your Demat Account"
 *   - ICICI ("ICICI Bank Statement from …") and HDFC ("HDFC Bank Combined Email Statement …")
 *     statement emails, of which it sends only the PDF attachments
 *   - CDSL's monthly Consolidated Account Statement (CAS) emails, PDF attachment only
 *   - SBI Card ("Transaction Alert …"), Axis Bank ("… spent on credit card …"), ICICI ("Transaction alert
 *     for your ICICI Bank Credit Card") and RBL ("… spent at … on RBL Bank credit card …") spend alerts
 * and only sends them to your dashboard. PDFs stay locked in transit: the dashboard opens them with
 * passwords kept in Vercel (STATEMENT_PASSWORD_ICICI / STATEMENT_PASSWORD_HDFC / STATEMENT_PASSWORD_CAS).
 *
 * Setup (once): see README → "Automatic demat sync from Gmail" and "Bank statements".
 *   1. Project Settings → Script properties:
 *        DHAN_URL    https://<your-app>.vercel.app
 *        DHAN_TOKEN  the same value as INGEST_TOKEN in Vercel
 *        STATEMENTS_ONLY  yes   (only in another Gmail account that doesn't get the CDSL emails, so
 *                               it doesn't report a CDSL sync it never did; it still sends any bank
 *                               statements and credit card alerts it finds)
 *        CAS_QUERY   optional Gmail search for the CAS emails, if CAS_QUERY below doesn't find them
 *                    (run listCasEmails to check)
 *        CARD_QUERY  optional Gmail search for credit card alerts (run listCardEmails to check)
 *        CARD_STATEMENT_QUERY  optional Gmail search for credit card statement emails (SBI Card, ICICI,
 *                    and Google Pay's "New bill from … Credit Card" notices)
 *   2. Run setup() once and approve the permissions. It processes your past emails (in batches)
 *      and schedules syncAll() to run every hour.
 */

const QUERY = 'from:services@cdslindia.co.in subject:"Transactions In Your Demat Account"';
const STATEMENT_QUERY = 'has:attachment filename:pdf {subject:"ICICI Bank Statement from" subject:"HDFC Bank Combined Email Statement"}';
const MAX_EMAILS_PER_RUN = 60; // keeps each run well inside Apps Script's 6-minute limit
const MAX_STATEMENT_EMAILS_PER_RUN = 6; // each PDF takes a few seconds to read
// CDSL's monthly CAS. CDSL's transaction alerts have no PDF, so any CDSL email with a PDF is a
// candidate; the dashboard skips PDFs that aren't a CAS. Override with the CAS_QUERY property.
const CAS_QUERY = 'has:attachment filename:pdf {from:cdslstatement.com from:cdslindia.co.in from:cdslindia.com}';
const CAS_FIRST_RUN = 'newer_than:1y'; // the latest CAS is the one that counts; skip years of old ones
// Credit card spend alerts, found by their wording (SBI Card's and RBL's body text, Axis's and ICICI's
// subject) so a change of sender address doesn't stop them. The dashboard reads SBI Card, Axis Bank, ICICI
// and RBL formats and skips other emails the search happens to match. Override with the CARD_QUERY property.
const CARD_QUERY = '{"spent on your SBI Credit Card ending" subject:"spent on credit card" subject:"Transaction alert for your ICICI Bank Credit Card" "on RBL Bank credit card" subject:"Your RBL Bank Credit Card has just been"}';
const CARD_FIRST_RUN = 'newer_than:6m';
// SBI Card's and ICICI's monthly credit card statement emails, and Google Pay's "New bill from … Credit
// Card" notices (read for Axis and RBL cards): the total amount due resets what the dashboard says you owe.
// Override with the CARD_STATEMENT_QUERY property.
const CARD_STATEMENT_QUERY = '{"monthly statement of your SBI Credit Card" subject:"ICICI Bank Credit Card Statement for the period" ("New bill from" "Bill Amount" "Due Date" "Credit Card")}';
const MAX_CARD_EMAILS_PER_RUN = 100;

function setup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => ['syncCdsl', 'syncAll'].includes(t.getHandlerFunction()))
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncAll').timeBased().everyHours(1).create();
  syncAll();
}

function syncAll() {
  const props = PropertiesService.getScriptProperties();
  const base = (props.getProperty('DHAN_URL') || '').replace(/\/+$/, '');
  const token = props.getProperty('DHAN_TOKEN');
  if (!base || !token) throw new Error('Set DHAN_URL and DHAN_TOKEN under Project Settings → Script properties.');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // a previous run is still going

  try {
    if (!/^(yes|true|1)$/i.test(props.getProperty('STATEMENTS_ONLY') || '')) {
      syncCdslEmails(props, base, token);
      syncCasEmails(props, base, token);
    }
    syncStatementEmails(props, base, token);
    syncCardEmails(props, base, token);
  } finally {
    lock.releaseLock();
  }
}

// The hourly trigger was called syncCdsl before statements were added; keep it working.
function syncCdsl() {
  syncAll();
}

// Emails newer than the time stored in `property`, oldest first. Tracked by time, not by Gmail
// label: these emails share a subject, so Gmail threads them together and a label on the thread
// would hide new emails added to it.
function newEmails(query, props, property) {
  const since = Number(props.getProperty(property) || 0);
  const search = since ? `${query} after:${Math.floor(since / 1000) - 86400}` : query;
  const emails = [];
  for (let start = 0; ; start += 100) {
    const threads = GmailApp.search(search, start, 100);
    threads.forEach((thread) => thread.getMessages().forEach((message) => {
      if (message.getDate().getTime() > since) emails.push(message);
    }));
    if (threads.length < 100) break;
  }
  return emails.sort((a, b) => a.getDate().getTime() - b.getDate().getTime());
}

function syncCdslEmails(props, base, token) {
  const emails = newEmails(QUERY, props, 'LAST_EMAIL_MS');
  let added = 0;
  let pledges = 0;
  let unreadable = 0;
  const batch = emails.slice(0, MAX_EMAILS_PER_RUN);
  for (const message of batch) {
    const response = post(base, token, '/api/ingest/cdsl', { html: message.getBody(), text: message.getPlainBody() });
    const status = response.getResponseCode();
    if (status === 422) unreadable += 1; // not a transaction table; skip it
    else if (status >= 300) throw new Error(`Dashboard answered ${status}: ${response.getContentText().slice(0, 200)}`); // retried next run
    else {
      const result = JSON.parse(response.getContentText());
      added += result.added || 0;
      if (!result.rows && result.pledges) pledges += 1; // pledge/unpledge notice: holdings unchanged
    }
    props.setProperty('LAST_EMAIL_MS', String(message.getDate().getTime()));
  }

  post(base, token, '/api/ingest/cdsl', { ping: true });
  const left = emails.length - batch.length;
  console.log(`Sent ${batch.length} CDSL email(s): ${added} new transaction(s), ${pledges} pledge notice(s) skipped, ${unreadable} unreadable.${left ? ` ${left} more email(s) left for the next run.` : ''}`);
}

function syncStatementEmails(props, base, token) {
  const emails = newEmails(STATEMENT_QUERY, props, 'LAST_STATEMENT_MS');
  const batch = emails.slice(0, MAX_STATEMENT_EMAILS_PER_RUN);
  const imported = [];
  const locked = [];
  let lockedReason = '';
  let skipped = 0;
  for (const message of batch) {
    const pdfs = message.getAttachments().filter((a) => a.getContentType() === 'application/pdf' || /\.pdf$/i.test(a.getName()));
    for (const pdf of pdfs) {
      const response = post(base, token, '/api/ingest/statement', { pdf: Utilities.base64Encode(pdf.getBytes()) });
      const status = response.getResponseCode();
      if (status === 201) JSON.parse(response.getContentText()).statements.forEach((s) => imported.push(`${s.bank} ••${s.accountHint} ${s.periodFrom}→${s.periodTo} (${s.rows} rows${s.warnings.length ? `; ${s.warnings.join('; ')}` : ''})`));
      else if (status === 423) { // no STATEMENT_PASSWORD_* opens it
        locked.push(`"${message.getSubject()}" → ${pdf.getName()}`);
        lockedReason = JSON.parse(response.getContentText()).error || lockedReason;
      }
      else if (status === 422) skipped += 1; // a PDF that isn't a savings account statement
      else throw new Error(`Dashboard answered ${status}: ${response.getContentText().slice(0, 200)}`); // retried next run
    }
    props.setProperty('LAST_STATEMENT_MS', String(message.getDate().getTime()));
  }
  if (!batch.length) return;
  const left = emails.length - batch.length;
  console.log([
    `Read ${batch.length} statement email(s): ${imported.length} statement(s) imported${imported.length ? `:\n  ${imported.join('\n  ')}` : '.'}`,
    locked.length ? `${locked.length} PDF(s) still locked. Dashboard says: ${lockedReason}\nAfter fixing it in Vercel and redeploying, run resetStatements and then syncAll:\n  ${locked.join('\n  ')}` : '',
    skipped ? `${skipped} other PDF(s) skipped (not a savings account statement).` : '',
    left ? `${left} more statement email(s) left for the next run.` : '',
  ].filter(Boolean).join('\n'));
}

// Monthly CDSL CAS: the dashboard takes its holdings as the truth on its "as on" date.
function syncCasEmails(props, base, token) {
  const query = props.getProperty('CAS_QUERY') || CAS_QUERY;
  const emails = newEmails(props.getProperty('LAST_CAS_MS') ? query : `${query} ${CAS_FIRST_RUN}`, props, 'LAST_CAS_MS');
  const batch = emails.slice(0, MAX_STATEMENT_EMAILS_PER_RUN);
  const imported = [];
  const locked = [];
  let lockedReason = '';
  let skipped = 0;
  for (const message of batch) {
    const pdfs = message.getAttachments().filter((a) => a.getContentType() === 'application/pdf' || /\.pdf$/i.test(a.getName()));
    for (const pdf of pdfs) {
      const response = post(base, token, '/api/ingest/statement', { pdf: Utilities.base64Encode(pdf.getBytes()) });
      const status = response.getResponseCode();
      if (status === 201) {
        const cas = JSON.parse(response.getContentText()).cas;
        if (!cas) { skipped += 1; continue; } // a bank statement sent from a CDSL address? stored all the same
        const accounts = cas.accounts.filter((a) => a.holdings).map((a) => `${a.dp} (${a.depository}): ${a.holdings}`).join(', ');
        imported.push(`as on ${cas.asOf}: ${accounts || 'no holdings'}${cas.warnings.length ? `; ${cas.warnings.join('; ')}` : ''}`);
      } else if (status === 423) {
        locked.push(`"${message.getSubject()}" → ${pdf.getName()}`);
        lockedReason = JSON.parse(response.getContentText()).error || lockedReason;
      } else if (status === 422) skipped += 1; // a CDSL PDF that isn't a CAS
      else throw new Error(`Dashboard answered ${status}: ${response.getContentText().slice(0, 200)}`); // retried next run
    }
    props.setProperty('LAST_CAS_MS', String(message.getDate().getTime()));
  }
  if (!batch.length) return;
  const left = emails.length - batch.length;
  console.log([
    `Read ${batch.length} CDSL CAS email(s): ${imported.length} CAS imported${imported.length ? `:\n  ${imported.join('\n  ')}` : '.'}`,
    locked.length ? `${locked.length} CAS PDF(s) still locked. Dashboard says: ${lockedReason}\nAdd STATEMENT_PASSWORD_CAS in Vercel (your PAN in capitals), redeploy, then run resetCas and syncAll:\n  ${locked.join('\n  ')}` : '',
    skipped ? `${skipped} other CDSL PDF(s) skipped (not a CAS).` : '',
    left ? `${left} more CAS email(s) left for the next run.` : '',
  ].filter(Boolean).join('\n'));
}

// Credit card spend alerts (SBI Card, Axis, ICICI, RBL), each one spending transaction on the dashboard, and SBI
// Card's monthly statement emails, whose amount due resets what you owe on the card.
function syncCardEmails(props, base, token) {
  sendCardEmails(props, base, token, props.getProperty('CARD_QUERY') || CARD_QUERY, 'LAST_CARD_MS', (n, added, duplicates, skipped) =>
    `Sent ${n} credit card email(s): ${added} new spend(s), ${duplicates} already recorded, ${skipped} not a spend alert.`);
  sendCardEmails(props, base, token, props.getProperty('CARD_STATEMENT_QUERY') || CARD_STATEMENT_QUERY, 'LAST_CARD_STATEMENT_MS', (n, added, duplicates, skipped) =>
    `Sent ${n} card statement email(s): ${added} new, ${duplicates} already recorded${skipped ? `, ${skipped} the dashboard couldn't read (run showCardStatementText)` : ''}.`);
}

function sendCardEmails(props, base, token, query, property, describe) {
  const emails = newEmails(props.getProperty(property) ? query : `${query} ${CARD_FIRST_RUN}`, props, property);
  const batch = emails.slice(0, MAX_CARD_EMAILS_PER_RUN);
  let added = 0;
  let duplicates = 0;
  let skipped = 0;
  for (const message of batch) {
    const response = post(base, token, '/api/ingest/sms', {
      email_text: `${message.getSubject()}\n${message.getPlainBody()}`.slice(0, 20000),
      received_at: message.getDate().toISOString(),
    });
    const status = response.getResponseCode();
    if (status === 201) added += 1;
    else if (status === 200) duplicates += 1;
    else if (status === 422) skipped += 1; // not something the dashboard reads (e.g. a payment received notice)
    else throw new Error(`Dashboard answered ${status}: ${response.getContentText().slice(0, 200)}`); // retried next run
    props.setProperty(property, String(message.getDate().getTime()));
  }
  if (!batch.length) return;
  const left = emails.length - batch.length;
  console.log(`${describe(batch.length, added, duplicates, skipped)}${left ? ` ${left} more left for the next run.` : ''}`);
}

function post(base, token, path, body) {
  return UrlFetchApp.fetch(`${base}${path}`, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Ingest-Token': token },
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  });
}

/**
 * Troubleshooting: runs the dashboard's exact email parser (copied from lib/cdsl.js) on your CDSL
 * emails and logs the first 3 it can't read (neither transactions nor pledge notices): the table
 * rows it saw and the plain text around the first ISIN. Sends nothing anywhere.
 */
function showUnreadable() {
  let shown = 0;
  let checked = 0;
  for (let start = 0; shown < 3; start += 100) {
    const threads = GmailApp.search(QUERY, start, 100);
    threads.forEach((thread) => thread.getMessages().forEach((message) => {
      checked += 1;
      const html = message.getBody();
      const text = message.getPlainBody();
      const read = readCdslEmail({ html, text });
      if (shown >= 3 || read.rows.length || read.pledges) return;
      shown += 1;
      const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
        .map(([, tr]) => [...tr.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, c]) => `[${cellText(c)}]`).join(' '))
        .filter((row) => /IN[A-Z0-9]{9}\d/.test(row));
      const flat = text.replace(/\s+/g, ' ');
      const at = flat.search(/IN[A-Z0-9]{9}\d/);
      console.log(`${message.getDate()}\nHTML rows with an ISIN (${rows.length}):\n${rows.slice(0, 3).join('\n') || '(none: table not in <tr>/<td> form)'}\nPlain text near first ISIN:\n${flat.slice(Math.max(0, at - 150), at + 250)}`);
    }));
    if (threads.length < 100) break;
  }
  console.log(shown ? `Showed ${shown} unreadable email(s) out of ${checked} checked.` : `All ${checked} CDSL emails are readable.`);
}

// ---- Copy of the dashboard's parser (lib/cdsl.js), used only by showUnreadable ----
// Parses CDSL's "Transactions In Your Demat Account" emails (from services@cdslindia.co.in).
// Each row: Sr. No. | Company Name | ISIN | Quantity | Debit / Credit | Date and Time (dd/mm/yyyy, IST).
// Cells are found by what they contain, not their position, so a reordered table still parses.
// Only the transaction rows are kept; the greeting and account number in the email are ignored.
// CDSL uses the same email for pledges ("Pledge" / "Unpledge" in the Debit / Credit column, e.g. a
// broker pledging fund units as margin). Pledged units stay in the account, so those rows are
// counted but not recorded. Anything else (e.g. a pledge invocation) is left unread to be noticed.

const ISIN = /^IN[A-Z0-9]{9}\d$/;
const KIND = /^(credit|debit)$/i;
const PLEDGE = /^(un)?pledged?$/i;
const WHEN = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const NUMBER = /^[\d,]+(?:\.\d+)?$/;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decode = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&([a-z]+|#39);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
const cellText = (html) => decode(html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function toIso([, dd, mm, yyyy, hh, min, ss = '00']) {
  const iso = `${yyyy}-${mm}-${dd}T${hh.padStart(2, '0')}:${min}:${ss}+05:30`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) || Number(mm) > 12 || Number(dd) > 31 ? null : date.toISOString();
}

// "SBI FUNDS MANAGEMENT LIMITED#SBI MF-SBI GOLD FUND DIRECT PL GROWTH" -> "SBI MF-SBI GOLD FUND DIRECT PL GROWTH"
const cleanName = (name) => (name.includes('#') ? name.split('#').slice(1).join('#') : name).trim();

const isPledgeRow = (cells) => cells.some((c) => ISIN.test(c)) && cells.some((c) => WHEN.test(c)) && cells.some((c) => PLEDGE.test(c));

function rowFromCells(cells) {
  const isinAt = cells.findIndex((c) => ISIN.test(c));
  const kindAt = cells.findIndex((c) => KIND.test(c));
  const whenAt = cells.findIndex((c) => WHEN.test(c));
  if (isinAt < 0 || kindAt < 0 || whenAt < 0) return null;
  // Quantity is the first plain number after the ISIN (the serial number comes before it).
  const quantityAt = cells.findIndex((c, i) => i > isinAt && NUMBER.test(c));
  if (quantityAt < 0) return null;
  const units = Number(cells[quantityAt].replace(/,/g, ''));
  const at = toIso(WHEN.exec(cells[whenAt]));
  if (!(units > 0) || !at) return null;
  const name = cells.filter((c, i) => i < isinAt && !/^\d+$/.test(c)).sort((a, b) => b.length - a.length)[0] ?? '';
  return { isin: cells[isinAt], name: cleanName(name), units, kind: cells[kindAt].toLowerCase(), at };
}

function readHtml(html) {
  const rows = [];
  let pledges = 0;
  for (const [, tr] of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    // Skip rows that wrap a nested table; their inner rows are matched on their own.
    if (/<table\b/i.test(tr)) continue;
    const cells = [...tr.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, c]) => cellText(c));
    const row = rowFromCells(cells);
    if (row) rows.push(row);
    else if (isPledgeRow(cells)) pledges += 1;
  }
  return { rows, pledges };
}

// Fallback for a plain-text body: rows flatten to "1 NAME ISIN QTY Credit dd/mm/yyyy hh:mm:ss".
function readText(text) {
  const flat = text.replace(/\s+/g, ' ');
  const pattern = /(\d+)\s+(.+?)\s+(IN[A-Z0-9]{9}\d)\s+([\d,]+(?:\.\d+)?)\s+(Credit|Debit)\s+(\d{2}\/\d{2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?)/gi;
  const rows = [];
  for (const m of flat.matchAll(pattern)) {
    const name = m[2].split(/Date and Time/i).pop().replace(/^\s*\d+\s+/, '');
    const at = toIso(WHEN.exec(m[6]));
    const units = Number(m[4].replace(/,/g, ''));
    if (at && units > 0) rows.push({ isin: m[3], name: cleanName(name), units, kind: m[5].toLowerCase(), at });
  }
  const pledges = [...flat.matchAll(/IN[A-Z0-9]{9}\d\s+[\d,]+(?:\.\d+)?\s+(?:Un)?pledged?\s+\d{2}\/\d{2}\/\d{4}/gi)].length;
  return { rows, pledges };
}

// -> { rows: [{ isin, name, units, kind: 'credit' | 'debit', at }], pledges: number of pledge rows }
function readCdslEmail({ html = '', text = '' } = {}) {
  const fromHtml = html ? readHtml(String(html)) : { rows: [], pledges: 0 };
  return fromHtml.rows.length || fromHtml.pledges ? fromHtml : readText(String(text || cellText(String(html))));
}

const parseCdslEmail = (email) => readCdslEmail(email).rows;

/** Optional: send every CDSL email again (e.g. after clearing the dashboard's data). The dashboard ignores duplicates. */
function resetSync() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_EMAIL_MS');
}

/** Optional: send the last year's CDSL CAS emails again (e.g. after adding STATEMENT_PASSWORD_CAS). */
function resetCas() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_CAS_MS');
}

/** Check which emails the CAS search finds (subject, sender, PDF names), without sending anything. */
function listCasEmails() {
  const props = PropertiesService.getScriptProperties();
  const query = props.getProperty('CAS_QUERY') || CAS_QUERY;
  const threads = GmailApp.search(`${query} ${CAS_FIRST_RUN}`, 0, 20);
  const lines = [];
  threads.forEach((t) => t.getMessages().forEach((m) => {
    const pdfs = m.getAttachments().filter((a) => /\.pdf$/i.test(a.getName())).map((a) => a.getName());
    if (pdfs.length) lines.push(`${m.getDate().toISOString().slice(0, 10)}  ${m.getFrom()}  "${m.getSubject()}"  ${pdfs.join(', ')}`);
  }));
  console.log(lines.length ? `The CAS search finds:\n${lines.join('\n')}` : `No emails match: ${query}\nFind one CAS email in Gmail and set CAS_QUERY (Script properties) to a search that matches it, e.g. from:<sender> has:attachment filename:pdf`);
}

/** Optional: send the last 6 months of credit card alerts again. Ones already recorded are ignored. */
function resetCards() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_CARD_MS');
  PropertiesService.getScriptProperties().deleteProperty('LAST_CARD_STATEMENT_MS');
}

/** Check which emails the credit card search finds (date, sender, subject), without sending anything. */
function listCardEmails() {
  const props = PropertiesService.getScriptProperties();
  const query = props.getProperty('CARD_QUERY') || CARD_QUERY;
  const lines = [];
  GmailApp.search(`${query} ${CARD_FIRST_RUN}`, 0, 20).forEach((t) => t.getMessages().forEach((m) => {
    lines.push(`${m.getDate().toISOString().slice(0, 10)}  ${m.getFrom()}  "${m.getSubject()}"`);
  }));
  console.log(lines.length ? `The credit card search finds (latest 20 threads):\n${lines.join('\n')}` : `No emails match: ${query}\nFind one card alert in Gmail and set CARD_QUERY (Script properties) to a search that matches it.`);
}

/** Troubleshooting: logs the text the dashboard gets from the newest card alert, around "Limit". Sends nothing. */
function showCardText() {
  showNewestText(PropertiesService.getScriptProperties().getProperty('CARD_QUERY') || CARD_QUERY, /Limit/i);
}

/** Troubleshooting: logs the text the dashboard gets from the newest card statement email (SBI Card / ICICI), around "amount due". Sends nothing. */
function showCardStatementText() {
  showNewestText(PropertiesService.getScriptProperties().getProperty('CARD_STATEMENT_QUERY') || CARD_STATEMENT_QUERY, /amount due/i);
}

function showNewestText(query, near) {
  const thread = GmailApp.search(`${query} ${CARD_FIRST_RUN}`, 0, 1)[0];
  if (!thread) return console.log(`No emails match: ${query}`);
  const message = thread.getMessages().pop();
  const text = `${message.getSubject()}\n${message.getPlainBody()}`.replace(/\s+/g, ' ');
  const at = text.search(near);
  console.log(`${message.getDate()}\n${at < 0 ? `Nothing like ${near} in the text. Start of the text:\n${text.slice(0, 600)}` : text.slice(Math.max(0, at - 200), at + 300)}`);
}

/** Optional: send every bank statement again (e.g. after adding a statement password). Re-sent statements replace the stored copy. */
function resetStatements() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_STATEMENT_MS');
}
