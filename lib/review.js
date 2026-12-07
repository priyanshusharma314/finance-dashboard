import { CATEGORIES, KEPT_APART, merchantKey } from './categories.js';
import { loadEpf } from './epf.js';
import { askGemini } from './gemini.js';
import { redis } from './redis.js';
import { loadCategorisedRows } from './statements.js';
import { ownTransferCredits } from './summary.js';
import { fyLabel, loadWealthState, ppfFromSms } from './wealth.js';

// A financial year (April to March) in one place: money in, spent, invested and saved, where it
// went, the biggest month, subscriptions, net worth change, EPF and PPF. Worked out from your own
// rows here; Gemini (when a key is set) only turns the totals into three sentences, and is sent
// category totals and nothing else (no merchants, dates or accounts). Cached per year.

const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_MS = 5.5 * 3600 * 1000;
const istDay = (iso) => new Date(Date.parse(iso) + IST_MS).toISOString().slice(0, 10);
const rupees = (paise) => Math.round(paise / 100);

// The financial year a date (YYYY-MM-DD) falls in, by its starting year.
export const fyOf = (date) => (Number(date.slice(5, 7)) >= 4 ? Number(date.slice(0, 4)) : Number(date.slice(0, 4)) - 1);

// rows: categorised (any order). worth: nightly snapshots [{date,totalPaise}]. epf: loadEpf() result.
export function yearReview(rows, { fyStart, worth = [], epf = null, now = new Date() }) {
  const from = `${fyStart}-04-01`;
  const to = `${fyStart + 1}-03-31`;
  const today = istDay(new Date(now).toISOString());
  const inYear = rows.filter((tx) => { const d = istDay(tx.receivedAt); return d >= from && d <= to; });
  if (!inYear.length) return null;
  const own = ownTransferCredits(rows);
  const first = inYear.map((tx) => istDay(tx.receivedAt)).sort()[0];

  let inPaise = 0; let spentPaise = 0; let investedPaise = 0;
  const byCategory = new Map(); const byMerchant = new Map(); const byMonth = new Map(); const subs = new Map();
  for (const tx of inYear) {
    const month = istDay(tx.receivedAt).slice(0, 7);
    if (tx.kind === 'credit' && !tx.card && !own.has(tx)) inPaise += tx.amountPaise;
    if (tx.kind === 'debit' && tx.category === 'investments') investedPaise += tx.amountPaise;
    if (!tx.spending) continue;
    spentPaise += tx.amountPaise;
    byCategory.set(tx.category ?? 'other', (byCategory.get(tx.category ?? 'other') ?? 0) + tx.amountPaise);
    byMonth.set(month, (byMonth.get(month) ?? 0) + tx.amountPaise);
    const key = merchantKey(tx.merchant) || tx.merchant || 'Unknown';
    const m = byMerchant.get(key) ?? { merchant: tx.merchant, paise: 0, count: 0 };
    byMerchant.set(key, { merchant: m.merchant, paise: m.paise + tx.amountPaise, count: m.count + 1 });
    if (tx.category === 'subscriptions') subs.set(key, (subs.get(key) ?? 0) + tx.amountPaise);
  }

  const categories = [...byCategory].filter(([id]) => !KEPT_APART.has(id)).sort((a, b) => b[1] - a[1])
    .map(([id, paise]) => ({ id, label: LABEL.get(id) ?? 'Other', paise, pct: spentPaise ? Math.round((paise / spentPaise) * 100) : 0 }));
  const merchants = [...byMerchant.values()].sort((a, b) => b.paise - a.paise).slice(0, 5);
  const months = [...byMonth].sort(([a], [b]) => a.localeCompare(b)).map(([month, paise]) => ({ month, label: MONTHS[Number(month.slice(5, 7)) - 1], paise }));
  const biggest = months.reduce((a, b) => (b.paise > (a?.paise ?? -1) ? b : a), null);

  // Net worth: the first and last nightly snapshots inside the year.
  const snaps = worth.filter((s) => s.date >= from && s.date <= to).sort((a, b) => a.date.localeCompare(b.date));
  const netWorth = snaps.length >= 2 ? { fromDate: snaps[0].date, fromPaise: snaps[0].totalPaise, toDate: snaps.at(-1).date, toPaise: snaps.at(-1).totalPaise, changePaise: snaps.at(-1).totalPaise - snaps[0].totalPaise } : null;

  const label = fyLabel(fyStart);
  let epfYear = null;
  for (const a of epf?.accounts ?? []) {
    const y = a.passbook?.years?.find((x) => x.fy === label);
    if (!y) continue;
    const c = y.contributions ?? {}; const i = y.interest ?? {};
    epfYear ??= { contributedPaise: 0, interestPaise: 0 };
    epfYear.contributedPaise += (c.employeePaise ?? 0) + (c.employerPaise ?? 0);
    epfYear.interestPaise += (i.employeePaise ?? 0) + (i.employerPaise ?? 0);
  }
  const ppf = ppfFromSms(inYear);

  return {
    fy: label, fyStart, from, to,
    complete: today > to, partialFrom: first > `${fyStart}-04-15` ? first : null, // a quiet first fortnight isn't missing records
    inPaise, spentPaise, investedPaise, savedPaise: inPaise - spentPaise,
    ratePct: inPaise > 0 ? Math.round(((inPaise - spentPaise) / inPaise) * 1000) / 10 : null,
    categories: categories.slice(0, 6), merchants, months, biggest,
    subscriptions: subs.size ? { count: subs.size, paise: [...subs.values()].reduce((s, p) => s + p, 0) } : null,
    netWorth, epf: epfYear,
    ppf: ppf.length ? { deposits: ppf.length, paise: ppf.reduce((s, d) => s + d.paise, 0) } : null
  };
}

const SCHEMA = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] };
const SYSTEM = `You write a short year-in-review paragraph for someone's personal finance email, in Indian English, amounts in rupees with Indian digit grouping (e.g. ₹1,25,000).
You get one financial year's totals: money in, spent, invested, saved, savings rate, and spending by category. Write 3 plain sentences: how much came in and how much was kept, where most of the spending went, and one notable figure.
Use only the figures given. No advice, no judgement, no greetings, no emojis.`;

async function reviewText(review) {
  const key = `dhan:review:${review.fy}`;
  if (review.complete) {
    const cached = (await redis(['GET', key])).result;
    if (cached) return cached;
  }
  const input = JSON.stringify({
    year: `FY ${review.fy}${review.complete ? '' : ' (so far)'}`,
    money_in: rupees(review.inPaise), spent: rupees(review.spentPaise), invested: rupees(review.investedPaise),
    saved: rupees(review.savedPaise), savings_rate_pct: review.ratePct,
    categories: review.categories.map((c) => ({ name: c.label, amount: rupees(c.paise) }))
  });
  const { data, error } = await askGemini({ system: SYSTEM, input, schema: SCHEMA, maxTokens: 700 });
  const text = !error && typeof data?.summary === 'string' ? data.summary.replace(/\s+/g, ' ').trim().slice(0, 700) : null;
  // A finished year doesn't change, so its paragraph is kept; one still running is written fresh.
  if (text && review.complete) await redis(['SET', key, text, 'EX', String(400 * 86400)]);
  return text;
}

// The last complete financial year when Kosh has most of it, else this one so far.
// { fyStart } picks a year. { withText } adds the Gemini paragraph.
export async function loadYearReview({ fyStart = null, withText = true, now = new Date() } = {}) {
  const [rows, epf, wealth] = await Promise.all([loadCategorisedRows(), loadEpf().catch(() => null), loadWealthState()]);
  const current = fyOf(istDay(new Date(now).toISOString()));
  const worth = wealth.netWorthHistory.map((h) => ({ date: h.date, totalPaise: h.totalPaise }));
  const firstDay = new Map();
  for (const tx of rows) {
    const d = istDay(tx.receivedAt);
    const y = fyOf(d);
    if (y <= current && !(firstDay.get(y) <= d)) firstDay.set(y, d);
  }
  const years = [...firstDay.keys()].sort((a, b) => b - a);
  // The last complete year, if Kosh has at least its last three months (from 1 January); a sliver
  // of a year isn't much of a review, so otherwise this year so far.
  const pick = Number.isInteger(fyStart) ? fyStart : firstDay.get(current - 1) <= `${current}-01-01` ? current - 1 : current;
  const review = yearReview(rows, { fyStart: pick, worth, epf, now });
  const list = years.map((y) => ({ fyStart: y, label: fyLabel(y) }));
  if (!review) return { review: null, years: list };
  let text = null;
  if (withText) { try { text = await reviewText(review); } catch { /* the figures stand on their own */ } }
  return { review: { ...review, text }, years: list };
}
