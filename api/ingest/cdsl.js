import crypto from 'node:crypto';
import { readCdslEmail } from '../../lib/cdsl.js';
import { countUnparsed, markSync, recordRows } from '../../lib/demat.js';

// POST /api/ingest/cdsl, called by the Gmail Apps Script (scripts/gmail-cdsl-sync.gs).
//   { html, text }  one CDSL "Transactions In Your Demat Account" email body
//   { ping: true }  "sync ran, nothing new" so the dashboard can show when it last checked
// Auth: the same X-Ingest-Token as the SMS Shortcut. The email body is parsed and discarded;
// only ISIN, name, units, credit/debit and time are stored.

const MAX_BODY_CHARS = 400_000;

function constantTimeEqual(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export default async function handler(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ error: 'Method not allowed' });
  if (!constantTimeEqual(request.headers['x-ingest-token'], process.env.INGEST_TOKEN)) return response.status(401).json({ error: 'Unauthorised' });

  try {
    const body = typeof request.body === 'string' ? JSON.parse(request.body || '{}') : request.body ?? {};
    if (body.ping) {
      await markSync();
      return response.status(200).json({ ok: true });
    }
    const html = String(body.html ?? '');
    const text = String(body.text ?? '');
    if (html.length + text.length > MAX_BODY_CHARS) return response.status(413).json({ error: 'Email too large.' });

    const { rows, pledges } = readCdslEmail({ html, text });
    if (!rows.length && pledges) {
      // A pledge or unpledge notice: the units stay in the account, so holdings don't change.
      await markSync();
      return response.status(200).json({ ok: true, rows: 0, added: 0, pledges });
    }
    if (!rows.length) {
      await countUnparsed();
      return response.status(422).json({ error: 'No demat transactions found in this email.' });
    }
    const added = await recordRows(rows);
    await markSync();
    return response.status(added ? 201 : 200).json({ ok: true, rows: rows.length, added });
  } catch {
    return response.status(500).json({ error: 'Could not record these transactions.' });
  }
}
