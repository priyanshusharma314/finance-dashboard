import crypto from 'node:crypto';

const forbidden = /\b(otp|one[- ]?time password|password|cvv|pin|login|verification code)\b/i;
const amountPattern = /(?:₹|\b(?:inr|rs\.?)\s*)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i;

function constantTimeEqual(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseIciciAlert(rawMessage) {
  const message = rawMessage.replace(/\s+/g, ' ').trim();
  if (forbidden.test(message)) throw new Error('Sensitive or non-transaction message rejected.');

  const direction = /\bdebited\b/i.test(message) ? 'debit' : /\bcredited\b/i.test(message) ? 'credit' : null;
  const amountMatch = message.match(amountPattern);
  if (!direction || !amountMatch) throw new Error('Unrecognised transaction alert.');

  const paise = Math.round(Number(amountMatch[1].replace(/,/g, '')) * 100);
  if (!Number.isSafeInteger(paise) || paise <= 0) throw new Error('Invalid transaction amount.');

  const accountMatch = message.match(/(?:a\/?c|acct|account)\s*(?:no\.?|ending|xx|x)?\s*([xX*]{0,4}\d{2,4})/i);
  const merchantMatch = message.match(/(?:at|to|towards|via)\s+([^.;]+?)(?:\s+(?:on|ref|avl|bal)\b|[.;]|$)/i);
  return {
    id: crypto.createHash('sha256').update(message).digest('hex'),
    source: 'icici-sms',
    kind: direction,
    amountPaise: paise,
    accountHint: accountMatch?.[1] ?? null,
    merchant: merchantMatch?.[1]?.trim().slice(0, 80) ?? 'ICICI transaction',
    receivedAt: new Date().toISOString(),
    // Raw SMS is intentionally not stored. It can contain more data than the dashboard needs.
  };
}

async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Storage is not configured.');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error('Storage request failed.');
  return response.json();
}

export default async function handler(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ error: 'Method not allowed' });
  if (!constantTimeEqual(request.headers['x-ingest-token'], process.env.INGEST_TOKEN)) return response.status(401).json({ error: 'Unauthorised' });

  try {
    const rawMessage = String(request.body?.rawMessage ?? '');
    if (rawMessage.length < 20 || rawMessage.length > 1000) throw new Error('Invalid message size.');
    const transaction = parseIciciAlert(rawMessage);
    const seenKey = `dhan:seen:${transaction.id}`;
    const alreadySeen = await redis(['GET', seenKey]);
    if (alreadySeen.result) return response.status(200).json({ ok: true, duplicate: true });

    await Promise.all([
      redis(['SET', seenKey, '1', 'EX', 7776000]),
      redis(['LPUSH', 'dhan:transactions', JSON.stringify(transaction)]),
      redis(['LTRIM', 'dhan:transactions', '0', '999'])
    ]);
    return response.status(201).json({ ok: true, transaction: { ...transaction, amountPaise: undefined } });
  } catch (error) {
    return response.status(422).json({ error: error.message || 'Message was not accepted.' });
  }
}
