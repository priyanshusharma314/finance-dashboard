import crypto from 'node:crypto';
import { merchantKey } from './categories.js';

// What's coming up in the next 30 days, learned from your own payments (no AI):
//   - a merchant you pay from a bank account around the same day each month (SIPs, EMIs, rent,
//     card bills, bills) is expected again on that day; the more months it's seen, the surer;
//   - a loan's next EMI comes from the loan itself, and a card bill from the card's statement,
//     so those replace their learned twins;
//   - salary is learned the same way from credits.
// Days are IST. Auto-debits move a day or two around holidays, so the usual day is the median and
// payments within DAY_SLACK of it count as the same one.

const DAY = 864e5;
const LOOKBACK_DAYS = 120; // about four months of evidence
const DAY_SLACK = 4;
const AHEAD_DAYS = 30;
const LATE_DAYS = 5; // not seen yet but only a few days late: still listed, as "not seen yet"
// Everyday merchants where a monthly-looking pattern is chance.
const EVERYDAY = new Set(['food', 'groceries', 'travel', 'shopping', 'health', 'entertainment']);
const MIN_SALARY_PAISE = 10_000_00;

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
const istDate = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};
const daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate(); // month 1-12
const ymd = (year, month, day) => `${year}-${String(month).padStart(2, '0')}-${String(Math.min(day, daysIn(year, month))).padStart(2, '0')}`;
const addMonth = (year, month) => (month === 12 ? [year + 1, 1] : [year, month + 1]);
const between = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
export const ordinal = (n) => `${n}${[, 'st', 'nd', 'rd'][(n % 100 >> 3) ^ 1 && n % 10] || 'th'}`;

const CARD_ISSUER = [['SBI Card', /\bSBI/i], ['Axis Card', /\bAXIS/i], ['ICICI Card', /\bICICI/i], ['RBL Card', /\bRBL/i]];

function kindOf(tx) {
  if (tx.cardBill) return 'Card bill';
  if (tx.category === 'investments') return 'SIP';
  if (/\b(?:EMI|LOAN|FINANCE|NACH)\b/i.test(tx.merchant ?? '')) return 'EMI';
  return { rent: 'Rent', subscriptions: 'Subscription', bills: 'Bill', transfers: 'Transfer' }[tx.category] ?? 'Payment';
}

// Merchants paid around the same day in several recent months. `pick` filters the rows (debits or
// credits); each month's largest payment is the one that counts.
function patterns(rows, today, pick, { minMonths }) {
  const since = istDate(Date.parse(`${today}T00:00:00Z`) - LOOKBACK_DAYS * DAY);
  const groups = new Map();
  for (const tx of rows) {
    if (!pick(tx)) continue;
    const date = istDate(Date.parse(tx.receivedAt));
    if (date < since || date > today) continue;
    const key = merchantKey(tx.merchant);
    if (key) groups.set(key, [...(groups.get(key) ?? []), { tx, date }]);
  }
  const found = [];
  for (const [key, list] of groups) {
    const byMonth = new Map();
    for (const p of list) byMonth.set(p.date.slice(0, 7), [...(byMonth.get(p.date.slice(0, 7)) ?? []), p]);
    if ([...byMonth.values()].some((m) => m.length > 2)) continue; // paid often: not a monthly bill
    const monthly = [...byMonth.values()].map((m) => m.reduce((a, b) => (b.tx.amountPaise > a.tx.amountPaise ? b : a)));
    const needed = monthly[0] && (monthly[0].tx.category === 'transfers' ? Math.max(3, minMonths) : minMonths);
    if (monthly.length < needed) continue;
    if (between(monthly.reduce((x, y) => (y.date > x.date ? y : x)).date, today) > 45) continue; // stopped
    const day = median(monthly.map((p) => Number(p.date.slice(8, 10))));
    if (monthly.some((p) => Math.abs(Number(p.date.slice(8, 10)) - day) > DAY_SLACK)) continue;
    const recent = monthly.sort((a, b) => a.date.localeCompare(b.date)).slice(-3);
    const amountPaise = median(recent.map((p) => p.tx.amountPaise));
    const approx = recent.some((p) => Math.abs(p.tx.amountPaise - amountPaise) > amountPaise * 0.03);
    const months = Math.ceil(LOOKBACK_DAYS / 31);
    found.push({ key, day, amountPaise, approx, seen: monthly.length, months, last: recent.at(-1), monthsPaid: new Set(byMonth.keys()) });
  }
  return found;
}

// The next date a pattern is due: this month's usual day unless it's been paid this month (or is
// long past), else next month's.
function nextDue(pattern, today) {
  const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const thisMonth = ymd(year, month, pattern.day);
  const paid = pattern.monthsPaid.has(today.slice(0, 7));
  if (!paid && between(thisMonth, today) <= LATE_DAYS) return { date: thisMonth, late: thisMonth < today };
  const [ny, nm] = addMonth(year, month);
  return { date: ymd(ny, nm, pattern.day), late: false };
}

export function upcomingOf(rows, summary = {}, now = new Date()) {
  const today = istDate(new Date(now).getTime());
  const horizon = istDate(Date.parse(`${today}T00:00:00Z`) + AHEAD_DAYS * DAY);
  const items = [];
  const loans = (summary.loans ?? []).filter((l) => !l.closed);
  const cards = (summary.cards ?? []).filter((c) => c.statement && Number.isFinite(c.statement.totalDuePaise));

  const debits = patterns(rows, today, (tx) => tx.kind === 'debit' && !tx.card && tx.amountPaise > 0 && !EVERYDAY.has(tx.category), { minMonths: 2 });
  for (const p of debits) {
    const tx = p.last.tx;
    const kind = kindOf(tx);
    if (loans.some((l) => Math.abs(l.emiPaise - p.amountPaise) <= 100)) continue; // the loan itself says when
    const issuer = kind === 'Card bill' ? CARD_ISSUER.find(([, re]) => re.test(tx.merchant ?? ''))?.[0] : null;
    if (issuer && cards.some((c) => c.issuer === issuer)) continue; // the statement says when
    const { date, late } = nextDue(p, today);
    if (date > horizon) continue;
    items.push({
      id: `up:${hash(p.key)}`, kind, merchant: tx.merchant, date, late, direction: 'out',
      amountPaise: p.amountPaise, approx: p.approx, confidence: p.seen >= 3 ? 'usual' : 'learning',
      basis: `usually on the ${ordinal(p.day)} · seen ${p.seen} of the last ${p.months} months`,
      source: 'pattern', bank: tx.bank, accountHint: tx.accountHint ?? null
    });
  }

  for (const l of loans) {
    if (!l.nextEmiOn || l.nextEmiOn > horizon) continue;
    items.push({
      id: `up:${l.id}`, kind: 'EMI', merchant: `${l.lender} loan`, date: l.nextEmiOn, late: false, direction: 'out',
      amountPaise: l.emiPaise, approx: false, confidence: 'firm', basis: `EMI on the ${ordinal(l.emiDay)}`,
      source: 'loan', bank: l.lender, accountHint: null
    });
  }

  for (const c of cards) {
    const left = Math.max(0, c.statement.totalDuePaise - (c.paidPaise ?? 0));
    const due = c.statement.dueDate;
    if (!left || !due || due > horizon || between(due, today) > LATE_DAYS) continue;
    items.push({
      id: `up:card:${hash(c.issuer)}`, kind: 'Card bill', merchant: c.issuer, date: due, late: due < today, direction: 'out',
      amountPaise: left, approx: false, confidence: 'firm', basis: `${c.statement.month ?? 'Latest'} statement`,
      source: 'statement', bank: c.issuer, accountHint: null
    });
  }

  // Salary: the biggest credit that arrives around the same day each month.
  const credits = patterns(rows, today, (tx) => tx.kind === 'credit' && !tx.card && tx.amountPaise >= MIN_SALARY_PAISE, { minMonths: 2 })
    .filter((p) => !p.approx || p.last.tx.amountPaise <= p.amountPaise * 1.15)
    .sort((a, b) => b.amountPaise - a.amountPaise);
  let salary = null;
  if (credits[0]) {
    const p = credits[0];
    const { date } = nextDue(p, today);
    salary = { date, amountPaise: p.amountPaise, merchant: p.last.tx.merchant, confidence: p.seen >= 3 ? 'usual' : 'learning', basis: `usually on the ${ordinal(p.day)}` };
    if (date <= horizon) {
      items.push({ id: `up:${hash(`in|${p.key}`)}`, kind: 'Salary', merchant: p.last.tx.merchant, date, late: false, direction: 'in', amountPaise: p.amountPaise, approx: p.approx, confidence: salary.confidence, basis: salary.basis, source: 'pattern', bank: p.last.tx.bank, accountHint: p.last.tx.accountHint ?? null });
    }
  }

  items.sort((a, b) => a.date.localeCompare(b.date) || b.amountPaise - a.amountPaise);
  const out = items.filter((i) => i.direction === 'out');
  return {
    items,
    next30OutPaise: out.reduce((s, i) => s + i.amountPaise, 0),
    // Bank money needed before the next salary (all 30 days when there's no salary pattern yet).
    beforeSalaryOutPaise: out.filter((i) => !salary || i.date <= salary.date).reduce((s, i) => s + i.amountPaise, 0),
    salary
  };
}
