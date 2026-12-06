/**
 * Dhan Daily: send CDSL demat transaction emails from Gmail to the dashboard.
 *
 * Runs inside your own Google account (script.google.com), so no Google Cloud project, API keys or
 * third-party service is involved. It only reads emails from services@cdslindia.co.in with the
 * subject "Transactions In Your Demat Account", and only sends their contents to your dashboard.
 *
 * Setup (once): see README → "Automatic demat sync from Gmail".
 *   1. Project Settings → Script properties:
 *        DHAN_URL    https://<your-app>.vercel.app
 *        DHAN_TOKEN  the same value as INGEST_TOKEN in Vercel
 *   2. Run setup() once and approve the permissions. It processes your past CDSL emails (in batches)
 *      and schedules syncCdsl() to run every hour.
 */

const QUERY = 'from:services@cdslindia.co.in subject:"Transactions In Your Demat Account"';
const MAX_EMAILS_PER_RUN = 60; // keeps each run well inside Apps Script's 6-minute limit

function setup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'syncCdsl')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncCdsl').timeBased().everyHours(1).create();
  syncCdsl();
}

function syncCdsl() {
  const props = PropertiesService.getScriptProperties();
  const base = (props.getProperty('DHAN_URL') || '').replace(/\/+$/, '');
  const token = props.getProperty('DHAN_TOKEN');
  if (!base || !token) throw new Error('Set DHAN_URL and DHAN_TOKEN under Project Settings → Script properties.');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // a previous run is still going

  try {
    // Emails are tracked by time, not by Gmail label: CDSL emails share a subject, so Gmail threads
    // them together and a label on the thread would hide new emails added to it.
    const since = Number(props.getProperty('LAST_EMAIL_MS') || 0);
    const query = since ? `${QUERY} after:${Math.floor(since / 1000) - 86400}` : QUERY;

    const emails = [];
    for (let start = 0; ; start += 100) {
      const threads = GmailApp.search(query, start, 100);
      threads.forEach((thread) => thread.getMessages().forEach((message) => {
        if (message.getDate().getTime() > since) emails.push(message);
      }));
      if (threads.length < 100) break;
    }
    emails.sort((a, b) => a.getDate().getTime() - b.getDate().getTime());

    let added = 0;
    let pledges = 0;
    let unreadable = 0;
    const batch = emails.slice(0, MAX_EMAILS_PER_RUN);
    for (const message of batch) {
      const response = post(base, token, { html: message.getBody(), text: message.getPlainBody() });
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

    post(base, token, { ping: true });
    const left = emails.length - batch.length;
    console.log(`Sent ${batch.length} CDSL email(s): ${added} new transaction(s), ${pledges} pledge notice(s) skipped, ${unreadable} unreadable.${left ? ` ${left} older email(s) left for the next run.` : ''}`);
  } finally {
    lock.releaseLock();
  }
}

function post(base, token, body) {
  return UrlFetchApp.fetch(`${base}/api/ingest/cdsl`, {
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

/** Optional: start over (e.g. after clearing the dashboard's data). The dashboard ignores duplicates. */
function resetSync() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_EMAIL_MS');
}
