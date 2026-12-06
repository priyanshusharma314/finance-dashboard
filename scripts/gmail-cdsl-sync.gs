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
    let unreadable = 0;
    const batch = emails.slice(0, MAX_EMAILS_PER_RUN);
    for (const message of batch) {
      const response = post(base, token, { html: message.getBody(), text: message.getPlainBody() });
      const status = response.getResponseCode();
      if (status === 422) unreadable += 1; // not a transaction table; skip it
      else if (status >= 300) throw new Error(`Dashboard answered ${status}: ${response.getContentText().slice(0, 200)}`); // retried next run
      else added += JSON.parse(response.getContentText()).added || 0;
      props.setProperty('LAST_EMAIL_MS', String(message.getDate().getTime()));
    }

    post(base, token, { ping: true });
    const left = emails.length - batch.length;
    console.log(`Sent ${batch.length} CDSL email(s): ${added} new transaction(s), ${unreadable} unreadable.${left ? ` ${left} older email(s) left for the next run.` : ''}`);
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

/** Optional: start over (e.g. after clearing the dashboard's data). The dashboard ignores duplicates. */
function resetSync() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_EMAIL_MS');
}
