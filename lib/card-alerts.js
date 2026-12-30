import crypto from 'node:crypto';

// Credit card spend alerts from email (sent by the Gmail script to /api/ingest/sms as email_text):
//   SBI Card: "Rs.250.00 spent on your SBI Credit Card ending 1234 at SAMPLE MERCHANT on 14/11/26."
//   Axis:     subject "INR 500 spent on credit card no. XX5678", body "Transaction Amount: INR 500
//             Merchant Name: SAMPLE STORE Axis Bank Credit Card No. XX5678 Date & Time: 30-11-2026,
//             23:55:43 IST ..."
//   ICICI:    "Your ICICI Bank Credit Card XX1234 has been used for a transaction of INR 1,500.00 on
//             Nov 01, 2026 at 04:39:24. Info: SAMPLE STORE. The Available Credit Limit on your card is
//             INR 2,00,000.00 and Total Credit Limit is INR 2,50,000.00."
//   RBL:      subject "Alert: Your RBL Bank Credit Card has just been swiped", body "INR1,250.00 spent at
//             SAMPLE STORE on RBL Bank credit card (1234) on 02-11-2026.AVL limit- INR50,000.00. Not
//             you? Call ...". Only the date is given, so the time is the email's. Other RBL wordings
//             ("… has been used for a transaction of INR 500.00 at SAMPLE STORE on …") are read by
//             the same pieces, in case online spends are worded differently.
// Kept: the amount, the card's last 4 digits, the merchant and the time, plus (Axis, ICICI, RBL) the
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

const IST_MS = 5.5 * 3600e3;
const istDayOf = (iso) => { const t = new Date(iso).getTime(); return Number.isNaN(t) ? null : new Date(t + IST_MS).toISOString().slice(0, 10); };
const pad2 = (n) => String(n).padStart(2, '0');
const realDay = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${pad2(m)}-${pad2(d)}` : null);

// An RBL alert must name RBL Bank and a credit card, give an amount that was spent (or "a transaction
// of" one) and the card's last four digits. Codes, refusals, refunds and bill payments are not spends;
// those words are looked for around the amount only, since a footer may say "never share your OTP".
function rbl(text, receivedAt) {
  if (!/\bRBL\s*Bank\b/i.test(text) || !/credit\s*card/i.test(text)) return null;

  const amount = new RegExp(String.raw`${AMOUNT}\s+(?:has been |was |is )?spent\b`, 'i').exec(text)
    ?? new RegExp(String.raw`\b(?:transaction|purchase) (?:of|for|worth)\s+${AMOUNT}`, 'i').exec(text)
    ?? new RegExp(String.raw`\bspent\s+${AMOUNT}`, 'i').exec(text)
    ?? new RegExp(String.raw`Transaction Amount:?\s*${AMOUNT}`, 'i').exec(text);
  const card = /credit\s*card\s*(?:account\s*)?(?:no\.?|number|ending(?:\s+(?:with|in))?)?\s*[:(]?\s*[Xx*\s-]{0,24}(\d{4})\b/i.exec(text);
  if (!amount || !card) return null;
  const around = text.slice(Math.max(0, amount.index - 120), amount.index + 180);
  if (/\b(?:OTP|one[- ]time password|declined|unsuccessful|failed|could not be processed|not (?:been )?processed|revers(?:ed|al)|refund(?:ed)?)\b/i.test(around)) return null;
  if (/\bpayment\b.{0,60}\b(?:received|credited)\b|\bhas been credited\b/i.test(around)) return null;

  // The merchant and the date are looked for from the amount onwards, past any greeting or header.
  const after = text.slice(amount.index);
  const merchant = /\bat\s+(?!\d{1,2}:\d{2})(.{2,60}?)(?:\s+(?:on|using|with|via)\s+(?:your\s+)?RBL\b|\s+on\s+\d{1,2}[-\/. ](?:\d{1,2}|[A-Za-z]{3})|\s+on\s+[A-Za-z]{3,9}\s+\d{1,2}\b|\.(?:\s|$)|\s*$)/i.exec(after)
    ?? /Merchant(?: Name)?:?\s*(.{2,60}?)\s+(?:Date|Card|RBL|Transaction|Available)\b/i.exec(text);

  const emailDay = istDayOf(receivedAt);
  let date = null;
  let rest = '';
  const numeric = /\b(?:on|dated?|Date(?:\s*&\s*Time)?:?)\s+(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})\b/i.exec(after);
  const dayFirst = /\b(?:on|dated?|Date(?:\s*&\s*Time)?:?)\s+(\d{1,2})[\s-]([A-Za-z]{3})[a-z]*[\s,-]+(\d{2,4})\b/i.exec(after);
  const monthFirst = /\b(?:on|dated?|Date(?:\s*&\s*Time)?:?)\s+([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(after);
  const found = [numeric, dayFirst, monthFirst].filter(Boolean).sort((x, y) => x.index - y.index)[0];
  if (found === numeric && numeric) date = realDay(year4(numeric[3]), Number(numeric[2]), Number(numeric[1]));
  else if (found === dayFirst && dayFirst) date = realDay(year4(dayFirst[3]), MONTHS[dayFirst[2].toLowerCase()] ?? 0, Number(dayFirst[1]));
  else if (found) date = realDay(monthFirst[3], MONTHS[monthFirst[1].toLowerCase()] ?? 0, Number(monthFirst[2]));
  if (found) rest = after.slice(found.index + found[0].length, found.index + found[0].length + 30);
  // A date far from the day the email arrived was read wrongly (or is some other date in the email).
  if (date && emailDay && Math.abs(Date.parse(date) - Date.parse(emailDay)) > 3 * 864e5) { date = null; rest = ''; }
  if (!date) date = emailDay;
  if (!date) return null;

  const clock = /^[\s,]*(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP])\.?M\b|^[\s,]*(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?/i.exec(rest);
  let time = null;
  if (clock) {
    let hour = Number(clock[1] ?? clock[5]);
    const half = clock[4]?.toUpperCase();
    if (half === 'P' && hour < 12) hour += 12;
    if (half === 'A' && hour === 12) hour = 0;
    const minute = Number(clock[2] ?? clock[6]);
    if (hour < 24 && minute < 60) time = `${pad2(hour)}:${pad2(minute)}:${clock[3] ?? clock[7] ?? '00'}`;
  }

  const available = new RegExp(String.raw`(?:Available|Avl\.?)\s*(?:Credit\s*)?(?:Limit|Lmt)\b[\s*^:.\-]{0,8}(?:is\s+)?${AMOUNT}`, 'i').exec(text);
  const total = new RegExp(String.raw`Total\s*(?:Credit\s*)?(?:Limit|Lmt)\b[\s*^:.\-]{0,8}(?:is\s+)?${AMOUNT}`, 'i').exec(text);
  return {
    bank: 'RBL Card', source: 'rbl-card-email', amount: amount[1], card: card[1], merchant: merchant?.[1] ?? 'RBL card spend',
    date, time, available: available?.[1] ?? null, total: total?.[1] ?? null
  };
}

// receivedAt: when the email arrived (ISO), used for the time of day when the alert gives only a date.
export function parseCardAlert(rawText, receivedAt = new Date().toISOString()) {
  const text = String(rawText).replace(/\s+/g, ' ').trim();
  const found = sbi(text) ?? axis(text) ?? icici(text, receivedAt) ?? rbl(text, receivedAt);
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
//   Google Pay: its notice of a card bill it fetched, for Axis and RBL cards (whose own statement
//             emails aren't read): "New bill from Axis Bank Credit Card … Bill Amount: Rs. 1234.50
//             Bill Category: Credit_card Account Name: … Due Date: Jan 4, 2027". No card digits, no
//             minimum due and no statement date, so the bill stands as of when the email arrived.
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
  return sbiStatement(text, receivedAt) ?? iciciStatement(text) ?? gpayCardBill(text, receivedAt);
}

// Only issuers whose own statement email Kosh doesn't read: a second notice of an SBI Card or ICICI
// bill would set the amount due back to the full bill after you had paid some of it.
const GPAY_ISSUER = { axis: 'Axis Card', rbl: 'RBL Card' };
function gpayCardBill(text, receivedAt) {
  const biller = /\bNew bill from\s+(Axis|RBL)\b[^:]{0,40}?Credit\s*Card/i.exec(text);
  if (!biller || !/Bill Category:?\s*Credit[_ ]?card/i.test(text)) return null;
  const amount = /Bill Amount:?\s*(?:Rs\.?|INR|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text);
  if (!amount) throw new Error('Could not read the bill amount.');
  const email = new Date(receivedAt);
  if (Number.isNaN(email.getTime())) throw new Error('Invalid email date.');
  const emailDay = new Date(email.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const dueText = /Due Date:?\s*(.{6,24})/i.exec(text)?.[1] ?? '';
  const dueDate = monthFirstDay(dueText) ?? dayOf(dueText);
  const totalDuePaise = toPaise(amount[1]);
  const bank = GPAY_ISSUER[biller[1].toLowerCase()];
  return {
    // By its due date, not the day the email came: a reminder for the same bill is the same bill.
    id: statementId('gpay-card-bill', bank, dueDate ?? emailDay, totalDuePaise),
    source: 'gpay-card-bill',
    bank,
    accountHint: null,
    month: `${MONTH_LABEL[Number(emailDay.slice(5, 7)) - 1]} ${emailDay.slice(0, 4)}`,
    totalDuePaise,
    minimumDuePaise: null,
    dueDate,
    at: email.toISOString()
  };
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
