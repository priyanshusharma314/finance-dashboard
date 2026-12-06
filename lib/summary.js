// Turns stored SMS-derived transactions into the numbers the dashboard and daily email show.
// All calendar maths is in IST: "today" and "this month" match what the user sees on their phone.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function istParts(isoOrMs) {
  const d = new Date(new Date(isoOrMs).getTime() + IST_OFFSET_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() };
}
const monthKey = (p) => `${p.year}-${String(p.month + 1).padStart(2, '0')}`;
const dayKey = (p) => `${monthKey(p)}-${String(p.day).padStart(2, '0')}`;

// Records saved before HDFC support have no `bank` field.
export const bankOf = (tx) => tx.bank ?? (tx.source === 'icici-sms' ? 'ICICI' : 'Bank');

// Paying a credit card bill from a bank account is not spending: the card's own alerts already
// counted each purchase. Only cards whose alerts are tracked (SBI Card, Axis) are recognised, plus
// CRED, which is how card bills are usually paid by UPI. The payment still moves the bank balance.
const BILL_TO = [
  ['SBI Card', /\b(?:SBI\s*CARDS?|SBICARDS?|SBI\s*CREDIT\s*CARD|SBI\s*CC|SBICC)\b/i],
  ['Axis Card', /\b(?:AXIS\s*(?:BANK\s*)?CREDIT\s*CARD|AXIS\s*CC|AXISCC|AXISCARD)\b/i],
  [null, /\b(?:CRED(?:\s*CLUB)?|CREDCLUB)\b/i] // CRED pays any card: not spending, but which card is unknown
];
const billTo = (tx) => (tx.kind === 'debit' && !tx.card ? BILL_TO.find(([, pattern]) => pattern.test(tx.merchant ?? '')) ?? null : null);
export const isCardBill = (tx) => billTo(tx) !== null;

// CARD_LIMITS (Vercel env), e.g. "SBI=100000, AXIS=250000": the credit limit per card issuer, shared
// by all of that issuer's cards. Kept out of the code on purpose.
export function parseCardLimits(text = '') {
  const limits = new Map();
  for (const part of String(text).split(/;|\n|,(?=\s*[A-Za-z])/)) { // "AXIS=2,50,000" keeps its commas
    const m = /^\s*(sbi|axis)\w*\s*[:=]\s*([\d,]+(?:\.\d+)?)\s*$/i.exec(part);
    if (m) limits.set(m[1].toLowerCase() === 'sbi' ? 'SBI Card' : 'Axis Card', Math.round(Number(m[2].replace(/,/g, '')) * 100));
  }
  return limits;
}

// Credit limit per issuer. Axis alerts report the available limit: that's exact as of the latest
// alert, plus any Axis bill payment seen since. SBI alerts don't, so for SBI the dashboard shows what
// you've spent since your last SBI Card bill payment.
function cardLimitsOf(rows, limits) {
  const issuers = new Set([...rows.filter((tx) => tx.card).map((tx) => tx.bank), ...limits.keys()]);
  return [...issuers].sort().map((issuer) => {
    const spends = rows.filter((tx) => tx.card && tx.bank === issuer); // newest first
    const payments = rows.filter((tx) => billTo(tx)?.[0] === issuer);
    const reported = spends.find((tx) => Number.isFinite(tx.availableLimitPaise));
    const limitPaise = limits.get(issuer) ?? spends.find((tx) => Number.isFinite(tx.creditLimitPaise))?.creditLimitPaise ?? null;
    const lastPayment = payments[0] ?? null;
    const out = { issuer, limitPaise, cards: [...new Set(spends.map((tx) => tx.accountHint))], lastPaymentAt: lastPayment?.receivedAt ?? null, lastPaymentPaise: lastPayment?.amountPaise ?? null };
    if (reported && limitPaise !== null) {
      const paidSince = payments.filter((tx) => tx.receivedAt > reported.receivedAt).reduce((total, tx) => total + tx.amountPaise, 0);
      const availablePaise = Math.min(limitPaise, reported.availableLimitPaise + paidSince);
      return { ...out, basis: 'alert', asOf: reported.receivedAt, availablePaise, usedPaise: limitPaise - availablePaise };
    }
    const since = lastPayment ? spends.filter((tx) => tx.receivedAt > lastPayment.receivedAt) : null;
    return { ...out, basis: 'spends', spentSincePaymentPaise: since ? since.reduce((total, tx) => total + tx.amountPaise, 0) : null };
  });
}

// Account balance: start from the latest known balance (an SMS "Avl bal", or a statement's closing
// balance at the end of its period, from `anchors`) and apply the transactions after it. So an SMS
// newer than the statement still moves the balance, and an older SMS never overrides a statement.
function balanceOf(accountRows, anchor) {
  const sms = accountRows.find((tx) => Number.isFinite(tx.balancePaise)); // newest first
  let start = anchor ? { balancePaise: anchor.balancePaise, at: anchor.at, source: 'statement' } : null;
  if (sms && (!start || sms.receivedAt > start.at)) start = { balancePaise: sms.balancePaise, at: sms.receivedAt, source: 'sms' };
  if (!start) return { balancePaise: null, balanceAt: null, balanceSource: null, sinceBalance: 0 };
  // After a statement, skip SMS it already contains (late alerts for its last days).
  const after = accountRows.filter((tx) => tx.receivedAt > start.at && !(start.source === 'statement' && (tx.confirmed || tx.source === 'statement')));
  const moved = after.reduce((total, tx) => total + (tx.kind === 'credit' ? tx.amountPaise : -tx.amountPaise), 0);
  return { balancePaise: start.balancePaise + moved, balanceAt: start.at, balanceSource: start.source, sinceBalance: after.length };
}

export function summarise(transactions, now = new Date(), { anchors = new Map(), cardLimits = new Map() } = {}) {
  const today = istParts(now);
  const thisMonth = monthKey(today);
  const lastMonthParts = today.month === 0 ? { year: today.year - 1, month: 11 } : { year: today.year, month: today.month - 1 };
  const lastMonth = monthKey(lastMonthParts);

  const rows = transactions
    .filter((tx) => tx && Number.isFinite(tx.amountPaise) && tx.receivedAt)
    .map((tx) => ({ ...tx, bank: bankOf(tx), ist: istParts(tx.receivedAt), cardBill: isCardBill(tx) }))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

  const monthRows = rows.filter((tx) => monthKey(tx.ist) === thisMonth);
  const debits = monthRows.filter((tx) => tx.kind === 'debit' && !tx.cardBill);
  const sum = (list) => list.reduce((total, tx) => total + tx.amountPaise, 0);

  // Same-day-of-month comparison, so early in the month isn't compared to a full month.
  const lastMonthToDate = rows.filter((tx) => monthKey(tx.ist) === lastMonth && tx.kind === 'debit' && !tx.cardBill && tx.ist.day <= today.day);

  const daysInMonth = new Date(Date.UTC(today.year, today.month + 1, 0)).getUTCDate();
  const daily = Array.from({ length: daysInMonth }, (_, i) => ({ day: i + 1, spentPaise: 0, future: i + 1 > today.day }));
  for (const tx of debits) daily[tx.ist.day - 1].spentPaise += tx.amountPaise;

  const merchants = new Map();
  for (const tx of debits) {
    const entry = merchants.get(tx.merchant) ?? { merchant: tx.merchant, spentPaise: 0, count: 0 };
    entry.spentPaise += tx.amountPaise;
    entry.count += 1;
    merchants.set(tx.merchant, entry);
  }

  const accounts = new Map();
  for (const tx of rows) {
    const id = `${tx.bank}:${tx.accountHint ?? '?'}`;
    const account = accounts.get(id) ?? { id, bank: tx.bank, accountHint: tx.accountHint ?? null, card: Boolean(tx.card), spentPaise: 0, receivedPaise: 0, lastSeenAt: tx.receivedAt, rows: [] };
    account.rows.push(tx);
    if (monthKey(tx.ist) === thisMonth) account[tx.kind === 'debit' ? 'spentPaise' : 'receivedPaise'] += tx.amountPaise;
    accounts.set(id, account);
  }
  // A statement for an account with no SMS yet still gives it a balance.
  for (const [id, anchor] of anchors) {
    if (accounts.has(id)) continue;
    const [bank, accountHint] = id.split(':');
    accounts.set(id, { id, bank, accountHint, spentPaise: 0, receivedPaise: 0, lastSeenAt: anchor.at, rows: [] });
  }
  for (const account of accounts.values()) {
    Object.assign(account, account.card ? { balancePaise: null, balanceAt: null, balanceSource: null, sinceBalance: 0 } : balanceOf(account.rows, anchors.get(account.id)));
    delete account.rows;
    delete account.id;
  }

  const biggest = debits.reduce((max, tx) => (!max || tx.amountPaise > max.amountPaise ? tx : max), null);
  const pick = (tx) => ({ merchant: tx.merchant, bank: tx.bank, accountHint: tx.accountHint ?? null, kind: tx.kind, amountPaise: tx.amountPaise, receivedAt: tx.receivedAt, fromStatement: tx.source === 'statement', card: Boolean(tx.card), cardBill: tx.cardBill });

  return {
    generatedAt: new Date(now).toISOString(),
    monthLabel: `${MONTHS[today.month]} ${today.year}`,
    totals: {
      spentPaise: sum(debits),
      cardBillsPaise: sum(monthRows.filter((tx) => tx.cardBill)),
      receivedPaise: sum(monthRows.filter((tx) => tx.kind === 'credit')),
      count: monthRows.length,
      spentTodayPaise: sum(debits.filter((tx) => dayKey(tx.ist) === dayKey(today))),
      lastMonthToDatePaise: sum(lastMonthToDate)
    },
    biggest: biggest ? pick(biggest) : null,
    daily,
    topMerchants: [...merchants.values()].sort((a, b) => b.spentPaise - a.spentPaise).slice(0, 6),
    accounts: [...accounts.values()].sort((a, b) => Number(a.card) - Number(b.card) || a.bank.localeCompare(b.bank)),
    cards: cardLimitsOf(rows, cardLimits),
    recent: rows.slice(0, 25).map(pick)
  };
}
