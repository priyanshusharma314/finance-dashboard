import crypto from 'node:crypto';

// Credit card spend alerts from email (sent by the Gmail script to /api/ingest/sms as email_text):
//   SBI Card: "Rs.250.00 spent on your SBI Credit Card ending 1234 at SAMPLE MERCHANT on 14/11/26."
//   Axis:     subject "INR 500 spent on credit card no. XX5678", body "Transaction Amount: INR 500
//             Merchant Name: SAMPLE STORE Axis Bank Credit Card No. XX5678 Date & Time: 30-11-2026,
//             23:55:43 IST ..."
//   ICICI:    "Your ICICI Bank Credit Card XX1234 has been used for a transaction of INR 1,500.00 on
//             Nov 01, 2026 at 04:39:24. Info: SAMPLE STORE. The Available Credit Limit on your card is
//             INR 2,00,000.00 and Total Credit Limit is INR 2,50,000.00."
// Kept: the amount, the card's last 4 digits, the merchant and the time, plus (Axis, ICICI) the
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

// ICICI's time has no AM/PM ("at 04:39:24" for 4:39 pm); pick the reading closest to when the email arrived.
function iciciTime(date, hh, rest, receivedAt) {
  const email = new Date(receivedAt).getTime();
  const options = [Number(hh), ...(Number(hh) < 12 ? [Number(hh) + 12] : [])]
    .map((h) => `${String(h).padStart(2, '0')}:${rest}`)
    .filter((t) => !Number.isNaN(new Date(`${date}T${t}+05:30`).getTime()));
  if (Number.isNaN(email)) return options[0];
  const gap = (t) => { const d = email - new Date(`${date}T${t}+05:30`).getTime(); return d >= -300e3 ? Math.abs(d) : Infinity; };
  return options.reduce((best, t) => (gap(t) < gap(best) ? t : best), options[0]);
}

function icici(text, receivedAt) {
  const m = new RegExp(String.raw`ICICI Bank Credit Card [X*]*(\d{4}) has been used for a transaction of ${AMOUNT} on ([A-Za-z]{3})[a-z]* (\d{1,2}),? (\d{4})(?: at (\d{1,2}):(\d{2}:\d{2}))?`, 'i').exec(text);
  if (!m) return null;
  const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[3].toLowerCase()) + 1;
  if (!month) return null;
  const date = `${m[5]}-${String(month).padStart(2, '0')}-${m[4].padStart(2, '0')}`;
  const merchant = /Info:?\s*(.+?)\.?\s+(?:The Available|In case|$)/i.exec(text);
  const available = new RegExp(String.raw`Available Credit Limit on your card is ${AMOUNT}`, 'i').exec(text);
  const total = new RegExp(String.raw`Total Credit Limit is ${AMOUNT}`, 'i').exec(text);
  return {
    bank: 'ICICI Card', source: 'icici-card-email', amount: m[2], card: m[1], merchant: merchant?.[1] ?? 'ICICI card spend',
    date, time: m[6] ? iciciTime(date, m[6], m[7], receivedAt) : null,
    available: available?.[1] ?? null, total: total?.[1] ?? null
  };
}

// receivedAt: when the email arrived (ISO), used for the time of day when the alert gives only a date.
export function parseCardAlert(rawText, receivedAt = new Date().toISOString()) {
  const text = String(rawText).replace(/\s+/g, ' ').trim();
  const found = sbi(text) ?? axis(text) ?? icici(text, receivedAt);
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

// Monthly credit card statement emails. Kept: the amounts due, the due date and the statement date.
// The PDF attachment is not read.
//   SBI Card: subject "Your SBI Card … Monthly Statement -Nov 2026", body "… SBI Credit Card ending
//             with XXXX XXXX XXXX XX12 …" and a summary table of Total amount due, Minimum amount due
//             and Payment due date (in the plain text the headers may come before the values).
//   ICICI:    subject "ICICI Bank Credit Card Statement for the period April 16 2026 to May 15 2026",
//             body "Payment due by June 3, 2026 … ICICI Bank Credit Card XX1234 … Minimum Amount Due:
//             ₹0.00 … Total Amount Due: ₹0.00".
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const NUMBER = String.raw`(?:Rs\.?|INR|₹)?\s*([\d,]+\.\d{2})`;
function dayOf(text) {
  const m = /(\d{1,2})[\s/-]+([A-Za-z]{3,9}|\d{1,2})[\s/,-]+(\d{2,4})/.exec(text ?? '');
  if (!m) return null;
  const month = /\d/.test(m[2]) ? Number(m[2]) : MONTHS[m[2].slice(0, 3).toLowerCase()];
  if (!month || Number(m[1]) > 31) return null;
  return `${year4(m[3])}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

// "May 15 2026" / "June 3, 2026" -> "2026-05-15"
function monthFirstDay(text) {
  const m = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(text ?? '');
  const month = m && MONTHS[m[1].slice(0, 3).toLowerCase()];
  return month ? `${m[3]}-${String(month).padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}
const statementId = (source, card, day, totalPaise) => crypto.createHash('sha256').update(`${source}|${card}|${day}|${totalPaise}`).digest('hex');
const MONTH_LABEL = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function iciciStatement(text) {
  if (!/ICICI Bank Credit Card Statement/i.test(text) || !/Total Amount Due/i.test(text)) return null;
  const period = /for the period\s+(.{6,20}?\d{4})\s+to\s+(.{6,20}?\d{4})/i.exec(text);
  const statementDay = monthFirstDay(period?.[2]);
  if (!statementDay) throw new Error('Could not read the statement period.');
  const total = new RegExp(String.raw`Total Amount Due[^\d]{0,30}?${NUMBER}`, 'i').exec(text);
  if (!total) throw new Error('Could not read the total amount due.');
  // A credit balance ("Cr") means nothing is owed.
  const totalDuePaise = /^\s*(?:Cr|CR)\b/.test(text.slice(total.index + total[0].length)) ? 0 : toPaise(total[1]);
  const minimum = new RegExp(String.raw`Minimum Amount Due[^\d]{0,30}?${NUMBER}`, 'i').exec(text)?.[1] ?? null;
  const card = /ICICI Bank Credit Card\s*[X*]+(\d{4})\b/i.exec(text)?.[1] ?? null;
  return {
    id: statementId('icici-card-statement', card, statementDay, totalDuePaise),
    source: 'icici-card-statement',
    bank: 'ICICI Card',
    accountHint: card,
    month: `${MONTH_LABEL[Number(statementDay.slice(5, 7)) - 1]} ${statementDay.slice(0, 4)}`,
    totalDuePaise,
    minimumDuePaise: minimum === null ? null : toPaise(minimum),
    dueDate: monthFirstDay(/Payment due\s*(?:date)?\s*:?\s*by\s*(.{6,20}?\d{4})/i.exec(text)?.[1]),
    at: new Date(`${statementDay}T23:59:59.999+05:30`).toISOString()
  };
}

export function parseCardStatement(rawText, receivedAt = new Date().toISOString()) {
  // Gmail's plain text puts image alt text in brackets, e.g. "Total amount due ([image: Rs.]) 0.00".
  const text = String(rawText).replace(/\[image:[^\]]*\]/gi, ' ').replace(/\s+/g, ' ').trim();
  return sbiStatement(text, receivedAt) ?? iciciStatement(text);
}

function sbiStatement(text, receivedAt) {
  if (!/SBI Card/i.test(text) || !/Monthly Statement/i.test(text) || !/Total amount due/i.test(text)) return null;
  // Values right after their own labels, or (table read row by row) the first values after the last header.
  const table = new RegExp(String.raw`Total amount due.{0,40}?Minimum amount due.{0,40}?Payment due date\W*${NUMBER}\s*${NUMBER}\s*(.{0,40})`, 'i').exec(text);
  const total = table?.[1] ?? new RegExp(String.raw`Total amount due[^\d]{0,30}?${NUMBER}`, 'i').exec(text)?.[1];
  const minimum = table?.[2] ?? new RegExp(String.raw`Minimum amount due[^\d]{0,30}?${NUMBER}`, 'i').exec(text)?.[1] ?? null;
  if (total === undefined) throw new Error('Could not read the total amount due.');
  const dueText = table?.[3] ?? /Payment due date\W{0,12}(.{0,40})/i.exec(text)?.[1] ?? '';
  const dueDate = /no payment required/i.test(dueText) ? null : dayOf(dueText);
  const card = /ending with[\sX*]*(\d{2,4})\b/i.exec(text)?.[1] ?? null;
  const month = /Monthly Statement\s*-?\s*([A-Za-z]{3,9})\s*(\d{4})/i.exec(text);
  // The statement covers spends up to its statement date. Use that date when the email gives it,
  // else the end of the day before the email arrived (SBI emails the statement a day or so later).
  const email = new Date(receivedAt);
  if (Number.isNaN(email.getTime())) throw new Error('Invalid email date.');
  const statementDay = dayOf(/Statement Date\W{0,12}(.{0,20})/i.exec(text)?.[1])
    ?? new Date(email.getTime() + 5.5 * 3600e3 - 864e5).toISOString().slice(0, 10);
  const at = new Date(`${statementDay}T23:59:59.999+05:30`).toISOString();
  const totalDuePaise = toPaise(total);
  return {
    id: statementId('sbi-card-statement', card, statementDay, totalDuePaise),
    source: 'sbi-card-statement',
    bank: 'SBI Card',
    accountHint: card,
    month: month ? `${month[1].slice(0, 3)} ${month[2]}` : null,
    totalDuePaise,
    minimumDuePaise: minimum === null ? null : toPaise(minimum),
    dueDate,
    at
  };
}
