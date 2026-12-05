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
const bankOf = (tx) => tx.bank ?? (tx.source === 'icici-sms' ? 'ICICI' : 'Bank');

export function summarise(transactions, now = new Date()) {
  const today = istParts(now);
  const thisMonth = monthKey(today);
  const lastMonthParts = today.month === 0 ? { year: today.year - 1, month: 11 } : { year: today.year, month: today.month - 1 };
  const lastMonth = monthKey(lastMonthParts);

  const rows = transactions
    .filter((tx) => tx && Number.isFinite(tx.amountPaise) && tx.receivedAt)
    .map((tx) => ({ ...tx, bank: bankOf(tx), ist: istParts(tx.receivedAt) }))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

  const monthRows = rows.filter((tx) => monthKey(tx.ist) === thisMonth);
  const debits = monthRows.filter((tx) => tx.kind === 'debit');
  const sum = (list) => list.reduce((total, tx) => total + tx.amountPaise, 0);

  // Same-day-of-month comparison, so early in the month isn't compared to a full month.
  const lastMonthToDate = rows.filter((tx) => monthKey(tx.ist) === lastMonth && tx.kind === 'debit' && tx.ist.day <= today.day);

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
    const account = accounts.get(id) ?? { bank: tx.bank, accountHint: tx.accountHint ?? null, balancePaise: null, balanceAt: null, spentPaise: 0, receivedPaise: 0, lastSeenAt: tx.receivedAt };
    // Rows are newest first, so the first balance seen is the latest one.
    if (account.balancePaise === null && Number.isFinite(tx.balancePaise)) {
      account.balancePaise = tx.balancePaise;
      account.balanceAt = tx.receivedAt;
    }
    if (monthKey(tx.ist) === thisMonth) account[tx.kind === 'debit' ? 'spentPaise' : 'receivedPaise'] += tx.amountPaise;
    accounts.set(id, account);
  }

  const biggest = debits.reduce((max, tx) => (!max || tx.amountPaise > max.amountPaise ? tx : max), null);
  const pick = (tx) => ({ merchant: tx.merchant, bank: tx.bank, accountHint: tx.accountHint ?? null, kind: tx.kind, amountPaise: tx.amountPaise, receivedAt: tx.receivedAt });

  return {
    generatedAt: new Date(now).toISOString(),
    monthLabel: `${MONTHS[today.month]} ${today.year}`,
    totals: {
      spentPaise: sum(debits),
      receivedPaise: sum(monthRows.filter((tx) => tx.kind === 'credit')),
      count: monthRows.length,
      spentTodayPaise: sum(debits.filter((tx) => dayKey(tx.ist) === dayKey(today))),
      lastMonthToDatePaise: sum(lastMonthToDate)
    },
    biggest: biggest ? pick(biggest) : null,
    daily,
    topMerchants: [...merchants.values()].sort((a, b) => b.spentPaise - a.spentPaise).slice(0, 6),
    accounts: [...accounts.values()].sort((a, b) => a.bank.localeCompare(b.bank)),
    recent: rows.slice(0, 25).map(pick)
  };
}
