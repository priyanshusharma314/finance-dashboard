import { KEPT_APART, merchantKey, isCashWithdrawal } from './categories.js';

// Turns stored SMS-derived transactions into the numbers the dashboard and daily email show.
// All calendar maths is in IST: "today" and "this month" match what the user sees on their phone.
// Spending is every debit except card bill payments (the card's own alerts count those purchases)
// and payments categorised as Investments or Self transfers, which are reported apart. Money sent to
// people (Transfers) is spending.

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
// counted each purchase. The payment still moves the bank balance, and is netted against what you
// owe on the card. CRED and generic "credit card bill" payments don't say which card they were for.
const BILL_TO = [
  ['SBI Card', /\b(?:SBI\s*CARDS?|SBICARDS?|SBI\s*CREDIT\s*CARD|SBI\s*CC|SBICC|SBICPSL)\b/i],
  ['Axis Card', /\b(?:AXIS\s*(?:BANK\s*)?CREDIT\s*CARD|AXIS\s*(?:BANK\s*)?CC|AXISCC|AXISCARD|AXIS\s*CARDS?)\b/i],
  // Statements cut descriptions short: "ICICI BANK CREDIT CA".
  ['ICICI Card', /\b(?:ICICI\s*(?:BANK\s*)?CREDIT\s*CA(?:RDS?)?|ICICI\s*(?:BANK\s*)?CC|ICICICC|ICICI\s*CARDS?)\b/i],
  ['RBL Card', /\b(?:RBL\s*(?:BANK\s*)?CREDIT\s*CA(?:RDS?)?|RBL\s*(?:BANK\s*)?CC|RBLCC|RBL\s*CARDS?)\b/i],
  [null, /\b(?:CRED(?:\s*CLUB)?|CREDCLUB|CREDIT\s*CARD\s*(?:BILL|PAYMENT)|CC\s*BILL\s*PAY(?:MENT)?)\b/i]
];
const billByName = (tx) => BILL_TO.find(([, pattern]) => pattern.test(tx.merchant ?? '')) ?? null;
const billTo = (tx) => (tx.kind === 'debit' && !tx.card ? (tx.billFor ? [tx.billFor] : billByName(tx)) : null);
export const isCardBill = (tx) => billTo(tx) !== null;

// A bill paid through a payments app (Google Pay, PhonePe …) names the app, not the card, so it would
// count as spending and leave the bill showing as due. It is recognised by its amount instead: a bank
// payment of exactly a card statement's total due, made after that statement and before the card's
// next one (45 days at most), is that bill's payment and gets `billFor` = the card. A whole-hundreds
// total could be matched by chance, so for those the payee must also read as a payments app.
const PAY_APP = /\b(?:GOOGLE|GPAY|PHONEPE|PAYTM|BILLDESK|BBPS|BHARAT\s*BILL|AMAZON\s*PAY|MOBIKWIK|FREECHARGE|RAZORPAY|PAYU)/i;
const BILL_WINDOW_MS = 45 * 864e5;
export function markBillPayments(transactions, statements = []) {
  const bills = statements.filter((st) => st?.bank && st.at && st.totalDuePaise > 0).sort((a, b) => a.at.localeCompare(b.at));
  if (!bills.length) return transactions;
  const open = transactions
    .filter((tx) => tx && tx.kind === 'debit' && !tx.card && !tx.billFor && tx.receivedAt && Number.isFinite(tx.amountPaise) && !billByName(tx))
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const billFor = new Map();
  for (const st of bills) {
    const from = new Date(st.at).getTime();
    const next = bills.find((other) => other.bank === st.bank && other.at > st.at);
    const until = Math.min(from + BILL_WINDOW_MS, next ? new Date(next.at).getTime() : Infinity);
    const payment = open.find((tx) => {
      const at = new Date(tx.receivedAt).getTime();
      return !billFor.has(tx) && tx.amountPaise === st.totalDuePaise && at >= from && at < until
        && (st.totalDuePaise % 10000 !== 0 || PAY_APP.test(tx.merchant ?? ''));
    });
    if (payment) billFor.set(payment, st.bank);
  }
  return billFor.size ? transactions.map((tx) => (billFor.has(tx) ? { ...tx, billFor: billFor.get(tx) } : tx)) : transactions;
}

// CARD_LIMITS (Vercel env), e.g. "SBI=100000, AXIS=250000, ICICI=200000, RBL=150000": the credit limit per card issuer, shared
// by all of that issuer's cards. Kept out of the code on purpose.
export function parseCardLimits(text = '') {
  const limits = new Map();
  for (const part of String(text).split(/;|\n|,(?=\s*[A-Za-z])/)) { // "AXIS=2,50,000" keeps its commas
    const m = /^\s*(sbi|axis|icici|rbl)\w*\s*[:=]\s*([\d,]+(?:\.\d+)?)\s*$/i.exec(part);
    if (m) limits.set({ sbi: 'SBI Card', axis: 'Axis Card', icici: 'ICICI Card', rbl: 'RBL Card' }[m[1].toLowerCase()], Math.round(Number(m[2].replace(/,/g, '')) * 100));
  }
  return limits;
}

// What you owe per card issuer, netted: every card spend adds to it and every bill payment from a
// bank account takes it down, never below zero (a payment for spends from before the alerts
// started just clears the balance). An Axis or ICICI alert reports the available and total limit, which
// resets the balance to the exact figure (total limit − available) as of that alert; an RBL alert reports
// only the available limit, so it does the same once CARD_LIMITS gives RBL's total. A card's monthly
// statement email (SBI Card) resets it to the statement's total amount due as of its statement date.
// A payment that doesn't name the card (CRED) goes to the only card with a balance, or to the card
// whose balance it equals; otherwise it can't be placed and is reported as unassigned. A payment
// matched to a statement by its amount (markBillPayments) goes to that statement's card.
function cardLimitsOf(rows, limits, statements = []) {
  const issuers = [...new Set([...rows.filter((tx) => tx.card).map((tx) => tx.bank), ...statements.map((st) => st.bank), ...limits.keys()])].sort();
  const state = new Map(issuers.map((issuer) => [issuer, { owedPaise: 0, seen: false, alertAt: null, alertTotalPaise: null, firstAt: null, lastPayment: null, paidPaise: 0, statement: null }]));
  let unassignedPaise = 0;
  const statementEvents = statements.filter((st) => st?.bank && st.at && Number.isFinite(st.totalDuePaise)).map((st) => ({ statementOf: st, receivedAt: st.at }));
  const events = [...rows.filter((tx) => (tx.card && state.has(tx.bank)) || billTo(tx)), ...statementEvents].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  for (const tx of events) {
    if (tx.statementOf) {
      const st = state.get(tx.statementOf.bank);
      Object.assign(st, { owedPaise: tx.statementOf.totalDuePaise, statement: tx.statementOf, alertAt: null, seen: true, paidPaise: 0, lastPayment: null });
      continue;
    }
    if (tx.card) {
      const st = state.get(tx.bank);
      st.firstAt ??= tx.receivedAt;
      if (Number.isFinite(tx.availableLimitPaise) && Number.isFinite(tx.creditLimitPaise ?? limits.get(tx.bank))) {
        st.alertTotalPaise = tx.creditLimitPaise ?? limits.get(tx.bank);
        st.owedPaise = Math.max(0, st.alertTotalPaise - tx.availableLimitPaise); // already includes this spend
        st.alertAt = tx.receivedAt;
        st.seen = true;
      } else st.owedPaise += tx.amountPaise;
      continue;
    }
    let issuer = billTo(tx)[0];
    if (!issuer) {
      const owing = issuers.filter((i) => state.get(i).owedPaise > 0);
      issuer = owing.length === 1 ? owing[0] : owing.find((i) => Math.abs(state.get(i).owedPaise - tx.amountPaise) <= 100) ?? null;
    }
    const st = issuer ? state.get(issuer) : null;
    if (!st) { unassignedPaise += tx.amountPaise; continue; }
    st.owedPaise = Math.max(0, st.owedPaise - tx.amountPaise);
    st.lastPayment = tx;
    st.paidPaise += tx.amountPaise;
    st.seen = true;
  }
  return issuers.map((issuer) => {
    const st = state.get(issuer);
    const spends = rows.filter((tx) => tx.card && tx.bank === issuer);
    const limitPaise = limits.get(issuer) ?? st.alertTotalPaise ?? null;
    // Before any payment or limit-reporting alert, the total of the alerts says little about what's owed.
    const owedPaise = st.seen ? st.owedPaise : null;
    return {
      issuer, limitPaise, cards: [...new Set(spends.map((tx) => tx.accountHint))],
      owedPaise,
      availablePaise: owedPaise !== null && limitPaise !== null ? Math.max(0, limitPaise - owedPaise) : null,
      basis: st.alertAt ? 'alert' : st.statement ? 'statement' : 'netted', asOf: st.alertAt, since: st.firstAt,
      statement: st.statement ? { month: st.statement.month, at: st.statement.at, totalDuePaise: st.statement.totalDuePaise, minimumDuePaise: st.statement.minimumDuePaise, dueDate: st.statement.dueDate } : null,
      lastPaymentAt: st.lastPayment?.receivedAt ?? null, lastPaymentPaise: st.lastPayment?.amountPaise ?? null, paidPaise: st.paidPaise,
      unassignedPaise
    };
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

// What the dashboard is given about one payment (a categorised row).
export const pickRow = (tx) => ({ id: tx.id ?? null, merchant: tx.merchant, bank: tx.bank, accountHint: tx.accountHint ?? null, kind: tx.kind, amountPaise: tx.amountPaise, receivedAt: tx.receivedAt, fromStatement: tx.source === 'statement', manualId: tx.source === 'manual' ? tx.id : null, card: Boolean(tx.card), cardBill: tx.cardBill, note: tx.note ?? null, tags: tx.tags ?? [], category: tx.category, categorySource: tx.categorySource, aiRead: Boolean(tx.aiRead) });

const uncategorised = () => ({ id: 'other', source: null });

// Every valid transaction with its IST date parts, category and whether it counts as spending,
// newest first.
export function categoriseRows(transactions, categorize = uncategorised) {
  const rows = transactions
    .filter((tx) => tx && Number.isFinite(tx.amountPaise) && tx.receivedAt)
    .map((tx) => {
      const row = { ...tx, bank: bankOf(tx), ist: istParts(tx.receivedAt), cardBill: isCardBill(tx) };
      const category = tx.kind !== 'debit' ? { id: null, source: null } : row.cardBill ? { id: 'cardbill', source: 'rule' } : categorize(row);
      row.category = category.id;
      row.categorySource = category.source;
      row.spending = tx.kind === 'debit' && !row.cardBill && !KEPT_APART.has(category.id);
      return row;
    });
  // The sending half of a move between your own accounts is not spending either. Only a debit that
  // reads as a transfer (or as nothing known) is taken for one, and never against your own choice.
  for (const debit of ownTransfers(rows).debits) {
    if (!['transfers', 'other'].includes(debit.category) || !['rule', 'ai', null].includes(debit.categorySource)) continue;
    debit.category = 'self';
    debit.categorySource = 'rule';
    debit.spending = false;
  }
  return rows.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

// Money moved between your own accounts: a debit from one and the same amount credited to another
// within two days. Returns both halves, { credits, debits }.
function ownTransfers(rows) {
  const debits = rows.filter((tx) => tx.kind === 'debit' && !tx.card).map((tx) => ({ tx, at: Date.parse(tx.receivedAt), used: false }));
  const credits = new Set();
  for (const credit of rows) {
    if (credit.kind !== 'credit' || credit.card) continue;
    const at = Date.parse(credit.receivedAt);
    const twin = debits.find((d) => !d.used && d.tx.amountPaise === credit.amountPaise && Math.abs(d.at - at) <= 2 * 864e5
      && `${d.tx.bank}:${d.tx.accountHint ?? '?'}` !== `${credit.bank}:${credit.accountHint ?? '?'}`);
    if (twin) { twin.used = true; credits.add(credit); }
  }
  return { credits, debits: new Set(debits.filter((d) => d.used).map((d) => d.tx)) };
}
// The receiving half isn't income.
export const ownTransferCredits = (rows) => ownTransfers(rows).credits;

// Money in, spent, invested and saved per month (oldest first). Saved is money in less spending:
// what's invested counts as saved.
export function cashflowOf(rows, now = new Date(), months = 12) {
  const today = istParts(now);
  const own = ownTransferCredits(rows);
  const list = Array.from({ length: months }, (_, i) => {
    const d = new Date(Date.UTC(today.year, today.month - months + 1 + i, 1));
    return { month: monthKey({ year: d.getUTCFullYear(), month: d.getUTCMonth() }), label: MONTHS[d.getUTCMonth()].slice(0, 3), inPaise: 0, spentPaise: 0, investedPaise: 0, current: i === months - 1 };
  });
  const index = new Map(list.map((m, i) => [m.month, i]));
  for (const tx of rows) {
    const m = list[index.get(monthKey(tx.ist))];
    if (!m) continue;
    if (tx.kind === 'credit' && !tx.card && !own.has(tx)) m.inPaise += tx.amountPaise;
    if (tx.spending) m.spentPaise += tx.amountPaise;
    if (tx.kind === 'debit' && tx.category === 'investments') m.investedPaise += tx.amountPaise;
  }
  const first = rows.length ? monthKey(rows.at(-1).ist) : null; // rows are newest first
  return list.map((m) => ({ ...m, savedPaise: m.inPaise - m.spentPaise, ratePct: m.inPaise > 0 ? Math.round(((m.inPaise - m.spentPaise) / m.inPaise) * 1000) / 10 : null, partial: first !== null && m.month === first }));
}

export function summarise(transactions, now = new Date(), { anchors = new Map(), cardLimits = new Map(), cardStatements = [], categorize = uncategorised, cash = null } = {}) {
  const today = istParts(now);
  const thisMonth = monthKey(today);
  const lastMonthParts = today.month === 0 ? { year: today.year - 1, month: 11 } : { year: today.year, month: today.month - 1 };
  const lastMonth = monthKey(lastMonthParts);

  const rows = categoriseRows(transactions, categorize);

  const monthRows = rows.filter((tx) => monthKey(tx.ist) === thisMonth);
  const debits = monthRows.filter((tx) => tx.spending);
  const sum = (list) => list.reduce((total, tx) => total + tx.amountPaise, 0);

  // Same-day-of-month comparison, so early in the month isn't compared to a full month.
  const lastMonthToDate = rows.filter((tx) => monthKey(tx.ist) === lastMonth && tx.spending && tx.ist.day <= today.day);

  // Spending per month for the last six months (this one so far), split into bank accounts and cards.
  const monthly = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(Date.UTC(today.year, today.month - 5 + i, 1));
    return { month: monthKey({ year: d.getUTCFullYear(), month: d.getUTCMonth() }), label: MONTHS[d.getUTCMonth()].slice(0, 3), bankSpentPaise: 0, cardSpentPaise: 0, categories: {}, current: i === 5 };
  });
  const monthIndex = new Map(monthly.map((m, i) => [m.month, i]));
  for (const tx of rows) {
    if (!tx.spending) continue;
    const m = monthly[monthIndex.get(monthKey(tx.ist))];
    if (!m) continue;
    m[tx.card ? 'cardSpentPaise' : 'bankSpentPaise'] += tx.amountPaise;
    m.categories[tx.category] = (m.categories[tx.category] ?? 0) + tx.amountPaise;
  }

  // This month by category: spending, biggest first, with its top merchants; Investments and
  // Self transfers separately.
  const byCategory = new Map();
  for (const tx of monthRows) {
    if (tx.kind !== 'debit' || tx.cardBill) continue;
    const entry = byCategory.get(tx.category) ?? { id: tx.category, spentPaise: 0, count: 0, merchants: new Map() };
    entry.spentPaise += tx.amountPaise;
    entry.count += 1;
    entry.merchants.set(tx.merchant, (entry.merchants.get(tx.merchant) ?? 0) + tx.amountPaise);
    byCategory.set(tx.category, entry);
  }
  const categoryList = [...byCategory.values()]
    .map((c) => ({ id: c.id, spentPaise: c.spentPaise, count: c.count, merchants: [...c.merchants].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name) }))
    .sort((a, b) => b.spentPaise - a.spentPaise);
  // Merchants nothing recognised yet (any month), biggest first: what the AI is asked about.
  const pending = new Map();
  for (const tx of rows) {
    if (tx.kind !== 'debit' || tx.cardBill || tx.categorySource !== null) continue;
    const key = merchantKey(tx.merchant);
    if (key) pending.set(key, (pending.get(key) ?? 0) + tx.amountPaise);
  }

  const daysInMonth = new Date(Date.UTC(today.year, today.month + 1, 0)).getUTCDate();
  const daily = Array.from({ length: daysInMonth }, (_, i) => ({ day: i + 1, spentPaise: 0, future: i + 1 > today.day }));
  for (const tx of debits) daily[tx.ist.day - 1].spentPaise += tx.amountPaise;

  const merchants = new Map();
  for (const tx of debits) {
    const entry = merchants.get(tx.merchant) ?? { merchant: tx.merchant, spentPaise: 0, count: 0, category: tx.category, categorySource: tx.categorySource };
    entry.spentPaise += tx.amountPaise;
    entry.count += 1;
    merchants.set(tx.merchant, entry);
  }

  const accounts = new Map();
  // Some alerts don't say which account (HDFC's transfer to PPF names only the PPF account). When the
  // bank has just one account Kosh knows of, that's the one; with several, it isn't guessed, and the
  // payment only counts in the totals.
  const hintsOf = new Map();
  for (const tx of rows) if (tx.accountHint && !tx.card) hintsOf.set(tx.bank, new Set([...(hintsOf.get(tx.bank) ?? []), tx.accountHint]));
  for (const [id] of anchors) { const [bank, h] = id.split(':'); if (h && h !== '?') hintsOf.set(bank, new Set([...(hintsOf.get(bank) ?? []), h])); }
  for (const tx of rows) {
    const known = hintsOf.get(tx.bank);
    if (!tx.accountHint && !tx.card && known?.size > 1) continue;
    const hint = tx.accountHint ?? (!tx.card && known?.size === 1 ? [...known][0] : null);
    const id = `${tx.bank}:${hint ?? '?'}`;
    const account = accounts.get(id) ?? { id, bank: tx.bank, accountHint: hint, card: Boolean(tx.card), spentPaise: 0, spendingPaise: 0, receivedPaise: 0, lastSeenAt: tx.receivedAt, rows: [] };
    account.rows.push(tx);
    if (monthKey(tx.ist) === thisMonth) {
      account[tx.kind === 'debit' ? 'spentPaise' : 'receivedPaise'] += tx.amountPaise;
      if (tx.spending) account.spendingPaise += tx.amountPaise;
    }
    accounts.set(id, account);
  }
  // A cash balance you set shows even before the first cash payment.
  if (cash && !accounts.has('Cash:?')) accounts.set('Cash:?', { id: 'Cash:?', bank: 'Cash', accountHint: null, card: false, spentPaise: 0, spendingPaise: 0, receivedPaise: 0, lastSeenAt: cash.at, rows: [] });
  // A statement for an account with no SMS yet still gives it a balance.
  for (const [id, anchor] of anchors) {
    if (accounts.has(id)) continue;
    const [bank, accountHint] = id.split(':');
    accounts.set(id, { id, bank, accountHint, spentPaise: 0, spendingPaise: 0, receivedPaise: 0, lastSeenAt: anchor.at, rows: [] });
  }
  // A card known only from its statement emails (no spend alerts in the period searched) still gets a row.
  for (const st of [...cardStatements].filter((x) => x?.bank && x.at).sort((a, b) => b.at.localeCompare(a.at))) {
    if ([...accounts.values()].some((a) => a.bank === st.bank)) continue;
    const id = `${st.bank}:${st.accountHint ?? '?'}`;
    accounts.set(id, { id, bank: st.bank, accountHint: st.accountHint ?? null, card: true, fromStatements: true, spentPaise: 0, spendingPaise: 0, receivedPaise: 0, lastSeenAt: st.at, rows: [] });
  }
  for (const account of accounts.values()) {
    if (account.bank === 'Cash' && !account.card) {
      // Cash in hand: what you counted (lib/wealth.js setCash), less cash payments added since, plus
      // cash received and cash taken out of the bank since. No balance is kept until you set one.
      if (cash) {
        const since = balanceOf(account.rows, { balancePaise: cash.balancePaise, at: cash.at });
        const withdrawals = rows.filter((tx) => tx.receivedAt > cash.at && isCashWithdrawal(tx));
        const withdrawnPaise = sum(withdrawals);
        Object.assign(account, { balancePaise: since.balancePaise + withdrawnPaise, balanceAt: cash.at, balanceSource: 'set', sinceBalance: since.sinceBalance + withdrawals.length, withdrawnPaise });
      } else Object.assign(account, { balancePaise: null, balanceAt: null, balanceSource: null, sinceBalance: 0 });
    } else Object.assign(account, account.card ? { balancePaise: null, balanceAt: null, balanceSource: null, sinceBalance: 0 } : balanceOf(account.rows, anchors.get(account.id)));
    delete account.rows;
    delete account.id;
  }

  // Emergency fund: what's in the bank against usual spending (the last three full months with data).
  const cashflow = cashflowOf(rows, now);
  const full = cashflow.filter((m) => !m.current && !m.partial && m.spentPaise > 0).slice(-3);
  const liquidPaise = [...accounts.values()].filter((a) => !a.card && a.bank !== 'Cash' && Number.isFinite(a.balancePaise)).reduce((t, a) => t + a.balancePaise, 0);
  const avgSpendPaise = full.length ? Math.round(full.reduce((t, m) => t + m.spentPaise, 0) / full.length) : null;
  const emergency = avgSpendPaise ? { months: Math.round((liquidPaise / avgSpendPaise) * 10) / 10, liquidPaise, avgSpendPaise, basedOn: full.length } : null;

  const biggest = debits.reduce((max, tx) => (!max || tx.amountPaise > max.amountPaise ? tx : max), null);
  const pick = pickRow;

  return {
    generatedAt: new Date(now).toISOString(),
    monthLabel: `${MONTHS[today.month]} ${today.year}`,
    totals: {
      spentPaise: sum(debits),
      bankSpentPaise: sum(debits.filter((tx) => !tx.card)),
      cardSpentPaise: sum(debits.filter((tx) => tx.card)),
      cardBillsPaise: sum(monthRows.filter((tx) => tx.cardBill)),
      investedPaise: sum(monthRows.filter((tx) => tx.category === 'investments')),
      transferredPaise: sum(monthRows.filter((tx) => tx.category === 'transfers')), // sent to people: part of spending
      movedPaise: sum(monthRows.filter((tx) => tx.category === 'self')),
      receivedPaise: sum(monthRows.filter((tx) => tx.kind === 'credit')),
      count: monthRows.length,
      spentTodayPaise: sum(debits.filter((tx) => dayKey(tx.ist) === dayKey(today))),
      lastMonthToDatePaise: sum(lastMonthToDate)
    },
    biggest: biggest ? pick(biggest) : null,
    daily,
    monthly: monthly.map((m) => ({ ...m, spentPaise: m.bankSpentPaise + m.cardSpentPaise })),
    categories: {
      spending: categoryList.filter((c) => !KEPT_APART.has(c.id)),
      apart: categoryList.filter((c) => KEPT_APART.has(c.id)),
      pending: pending.size,
      pendingKeys: [...pending].sort((a, b) => b[1] - a[1]).map(([key]) => key)
    },
    topMerchants: [...merchants.values()].sort((a, b) => b.spentPaise - a.spentPaise).slice(0, 6),
    accounts: [...accounts.values()].sort((a, b) => Number(a.card) - Number(b.card) || a.bank.localeCompare(b.bank)),
    cards: cardLimitsOf(rows, cardLimits, cardStatements),
    cashflow,
    emergency,
    recent: rows.slice(0, 25).map(pick)
  };
}
