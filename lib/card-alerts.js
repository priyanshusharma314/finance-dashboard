import crypto from 'node:crypto';

// Credit card spend alerts from email (sent by the Gmail script to /api/ingest/sms as email_text):
//   SBI Card: "Rs.250.00 spent on your SBI Credit Card ending 1234 at SAMPLE MERCHANT on 14/11/26."
//   Axis:     subject "INR 500 spent on credit card no. XX5678", body "Transaction Amount: INR 500
//             Merchant Name: SAMPLE STORE Axis Bank Credit Card No. XX5678 Date & Time: 30-11-2026,
//             23:55:43 IST ..."
// Kept: the amount, the card's last 4 digits, the merchant and the time, plus (Axis only) the
// available and total credit limit the alert reports. The email itself is never stored.

const AMOUNT = String.raw`(?:Rs\.?|INR|₹)\s*([\d,]+(?:\.\d{1,2})?)`;
const toPaise = (text) => Math.round(Number(text.replace(/,/g, '')) * 100);
const year4 = (yy) => (yy.length === 2 ? `20${yy}` : yy);
const tidyMerchant = (name) => name.replace(/\s+/g, ' ').trim().slice(0, 80);

function sbi(text) {
  const m = new RegExp(String.raw`${AMOUNT}\s+spent on your SBI Credit Card ending\s+(\d{4})\s+at\s+(.+?)\s+on\s+(\d{2})\/(\d{2})\/(\d{2,4})\b`, 'i').exec(text);
  if (!m) return null;
  return { bank: 'SBI Card', source: 'sbi-card-email', amount: m[1], card: m[2], merchant: m[3], date: `${year4(m[6])}-${m[5]}-${m[4]}`, time: null };
}

function axis(text) {
  if (!/Axis Bank/i.test(text)) return null;
  const amount = new RegExp(String.raw`Transaction Amount:?\s*${AMOUNT}`, 'i').exec(text)
    ?? new RegExp(String.raw`${AMOUNT}\s+spent on credit card`, 'i').exec(text);
  const card = /Credit Card No\.?:?\s*[X*]*(\d{4})\b/i.exec(text);
  const merchant = /Merchant Name:?\s*(.+?)\s+(?:Axis Bank Credit Card|Date\s*&\s*Time)/i.exec(text);
  const when = /Date\s*&\s*Time:?\s*(\d{2})-(\d{2})-(\d{4}),?\s*(\d{2}):(\d{2}):(\d{2})/i.exec(text);
  if (!amount || !card || !when) return null;
  // Both limits are across all of your Axis credit cards.
  // The label may come out of the HTML as "Available Limit*:", "Available Limit *:" or similar.
  const available = new RegExp(String.raw`Available (?:Credit )?Limit[\s*^:.\-]{0,8}${AMOUNT}`, 'i').exec(text);
  const total = new RegExp(String.raw`Total Credit Limit[\s*^:.\-]{0,8}${AMOUNT}`, 'i').exec(text);
  return {
    bank: 'Axis Card', source: 'axis-card-email', amount: amount[1], card: card[1], merchant: merchant?.[1] ?? 'Axis card spend',
    date: `${when[3]}-${when[2]}-${when[1]}`, time: `${when[4]}:${when[5]}:${when[6]}`,
    available: available?.[1] ?? null, total: total?.[1] ?? null
  };
}

// receivedAt: when the email arrived (ISO), used for the time of day when the alert gives only a date.
export function parseCardAlert(rawText, receivedAt = new Date().toISOString()) {
  const text = String(rawText).replace(/\s+/g, ' ').trim();
  const found = sbi(text) ?? axis(text);
  if (!found) throw new Error('Not a supported credit card spend alert.');

  const amountPaise = toPaise(found.amount);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw new Error('Invalid transaction amount.');

  let at;
  if (found.time) at = new Date(`${found.date}T${found.time}+05:30`);
  else {
    // SBI gives only the date: use the email's time if it arrived that day (IST), else midday.
    const email = new Date(receivedAt);
    const emailDay = Number.isNaN(email.getTime()) ? null : new Date(email.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
    at = emailDay === found.date ? email : new Date(`${found.date}T12:00:00+05:30`);
  }
  if (Number.isNaN(at.getTime())) throw new Error('Invalid transaction date.');

  const merchant = tidyMerchant(found.merchant);
  return {
    id: crypto.createHash('sha256').update(`${found.source}|${found.card}|${amountPaise}|${at.toISOString()}|${merchant}`).digest('hex'),
    source: found.source,
    bank: found.bank,
    card: true,
    kind: 'debit',
    amountPaise,
    balancePaise: null,
    accountHint: found.card,
    merchant,
    receivedAt: at.toISOString(),
    ...(found.available ? { availableLimitPaise: toPaise(found.available) } : {}),
    ...(found.total ? { creditLimitPaise: toPaise(found.total) } : {})
  };
}
