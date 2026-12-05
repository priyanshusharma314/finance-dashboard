import crypto from 'node:crypto';
import { parseBankAlert } from '../../lib/sms-parser.js';

function constantTimeEqual(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function redis(command) {
  // Vercel's Upstash integration injects KV_REST_API_*; a direct Upstash setup uses UPSTASH_REDIS_REST_*.
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('Storage is not configured.');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error('Storage request failed.');
  return response.json();
}

// POST /api/ingest/sms — accepts ICICI and HDFC alerts; the bank is detected from the message.
export default async function handler(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ error: 'Method not allowed' });
  if (!constantTimeEqual(request.headers['x-ingest-token'], process.env.INGEST_TOKEN)) return response.status(401).json({ error: 'Unauthorised' });

  try {
    const rawMessage = String(request.body?.sms_text ?? '');
    if (rawMessage.length < 20 || rawMessage.length > 1000) throw new Error('Invalid message size.');
    const transaction = parseBankAlert(rawMessage);
    const seenKey = `dhan:seen:${transaction.id}`;
    const alreadySeen = await redis(['GET', seenKey]);
    if (alreadySeen.result) return response.status(200).json({ ok: true, duplicate: true });

    await Promise.all([
      redis(['SET', seenKey, '1', 'EX', 7776000]),
      redis(['LPUSH', 'dhan:transactions', JSON.stringify(transaction)]),
      redis(['LTRIM', 'dhan:transactions', '0', '999'])
    ]);
    return response.status(201).json({ ok: true, transaction: { ...transaction, amountPaise: undefined, balancePaise: undefined } });
  } catch (error) {
    return response.status(422).json({ error: error.message || 'Message was not accepted.' });
  }
}
