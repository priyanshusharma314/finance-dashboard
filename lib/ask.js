import { CATEGORIES } from './categories.js';
import { askGemini } from './gemini.js';
import { loadCategorisedRows } from './statements.js';

// "Ask Kosh": a question in plain words → Gemini turns it into a lookup (what to measure, which
// category / merchant / account, which dates) → the lookup runs here, on your own data.
// Only the question and today's date are sent; no transactions, amounts or names leave the app.

const CATEGORY_IDS = CATEGORIES.map((c) => c.id);
const METRICS = ['spent', 'received', 'count', 'biggest', 'list'];
const GROUPS = ['none', 'month', 'category', 'merchant'];
const MAX_QUESTION = 300;

const SCHEMA = {
  type: 'object',
  properties: {
    understood: { type: 'boolean' },
    title: { type: 'string' },
    metric: { type: 'string', enum: METRICS },
    group_by: { type: 'string', enum: GROUPS },
    category: { type: 'string', enum: ['any', ...CATEGORY_IDS] },
    merchant: { type: 'string' },
    account: { type: 'string', enum: ['any', 'card', 'bank'] },
    from: { type: 'string' },
    to: { type: 'string' }
  },
  required: ['understood', 'title', 'metric', 'group_by', 'category', 'merchant', 'account', 'from', 'to']
};

const SYSTEM = `You turn a question about someone's own bank and card transactions in India into a lookup. You never see the data; the app runs the lookup.
Fields:
- metric: "spent" (total paid out), "received" (total money in), "count" (number of payments), "biggest" (the largest payments), "list" (the payments themselves).
- group_by: "month", "category" or "merchant" when the question compares or ranks them ("which month", "where does my money go", "top shops"); otherwise "none".
- category: one of ${CATEGORY_IDS.join(', ')}, or "any". food = eating out and food delivery; groceries = Blinkit, Zepto, supermarkets; travel = cabs, trains, flights, fuel; investments = SIPs, mutual funds, stocks; transfers = money sent to people.
- merchant: a shop or company name the question names (e.g. "Uber", "Swiggy"), as it would appear in a bank alert, upper-case; "" if none.
- account: "card" for credit cards, "bank" for bank accounts, "any" otherwise.
- from / to: the date range as YYYY-MM-DD, inclusive, worked out from today's date. "This month" = first of this month to today. "Last month" = that whole calendar month. "This year" = 1 January to today. No time given: the last 12 months.
- title: the lookup restated in a few words, e.g. "Uber spending, October 2026".
- understood: false if the question isn't about these transactions (e.g. stock tips, the weather) or can't be answered from them.`;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const istDay = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const rowDay = (row) => `${row.ist.year}-${String(row.ist.month + 1).padStart(2, '0')}-${String(row.ist.day).padStart(2, '0')}`;
const normalise = (text) => String(text ?? '').toUpperCase().replace(/[^A-Z0-9@&]+/g, ' ').replace(/\s+/g, ' ').trim();

// The lookup itself, run on categorised rows (newest first). Exported for tests.
export function runQuery(query, rows, today) {
  const metric = METRICS.includes(query.metric) ? query.metric : 'spent';
  const groupBy = GROUPS.includes(query.group_by) ? query.group_by : 'none';
  const category = CATEGORY_IDS.includes(query.category) ? query.category : 'any';
  const merchant = normalise(query.merchant).slice(0, 60);
  const account = ['card', 'bank'].includes(query.account) ? query.account : 'any';
  let to = ISO_DATE.test(query.to) ? query.to : today;
  if (to > today) to = today;
  let from = ISO_DATE.test(query.from) ? query.from : `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  if (from > to) [from, to] = [to, from];

  const incoming = metric === 'received';
  const matches = rows.filter((row) => {
    if (incoming ? row.kind !== 'credit' : row.kind !== 'debit') return false;
    const day = rowDay(row);
    if (day < from || day > to) return false;
    if (account === 'card' && !row.card) return false;
    if (account === 'bank' && row.card) return false;
    if (merchant && !normalise(row.merchant).includes(merchant)) return false;
    if (incoming) return true;
    // Spending questions skip card bills, investments and transfers unless asked about by name.
    if (category !== 'any') return row.category === category;
    return merchant ? row.category !== 'cardbill' : row.spending;
  });

  const total = matches.reduce((sum, row) => sum + row.amountPaise, 0);
  const earliest = rows.length ? rowDay(rows.at(-1)) : null;
  const payment = (row) => ({ date: rowDay(row), merchant: row.merchant, amountPaise: row.amountPaise, category: row.category, card: Boolean(row.card) });

  let groups = null;
  if (groupBy !== 'none' && (metric === 'spent' || metric === 'received' || metric === 'count')) {
    const keyOf = { month: (r) => rowDay(r).slice(0, 7), category: (r) => r.category ?? 'income', merchant: (r) => normalise(r.merchant) }[groupBy];
    const map = new Map();
    for (const row of matches) {
      const key = keyOf(row);
      const g = map.get(key) ?? { key, label: groupBy === 'merchant' ? row.merchant : key, amountPaise: 0, count: 0 };
      g.amountPaise += row.amountPaise;
      g.count += 1;
      map.set(key, g);
    }
    groups = [...map.values()];
    if (groupBy === 'month') {
      groups.sort((a, b) => a.key.localeCompare(b.key));
      for (const g of groups) g.label = `${MONTHS[Number(g.key.slice(5)) - 1]} ${g.key.slice(0, 4)}`;
    } else groups.sort((a, b) => (metric === 'count' ? b.count - a.count : b.amountPaise - a.amountPaise));
    groups = groups.slice(0, 12).map(({ label, amountPaise, count, key }) => ({ label, key, amountPaise, count }));
  }

  return {
    title: String(query.title ?? '').slice(0, 120),
    metric,
    groupBy,
    filters: { category, merchant, account, from, to },
    totalPaise: total,
    count: matches.length,
    groups,
    payments: metric === 'biggest' ? [...matches].sort((a, b) => b.amountPaise - a.amountPaise).slice(0, 8).map(payment)
      : metric === 'list' || (groupBy === 'none' && matches.length <= 8) ? matches.slice(0, 15).map(payment) : null,
    dataFrom: earliest,
    partial: Boolean(earliest && from < earliest)
  };
}

export async function ask(question, now = new Date()) {
  const text = String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUESTION);
  if (text.length < 3) return { error: 'Ask a question about your spending.' };
  const today = istDay(now.getTime());
  const weekday = new Intl.DateTimeFormat('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' }).format(now);
  const [{ data, error }, rows] = await Promise.all([
    askGemini({ system: SYSTEM, input: `Today is ${weekday}, ${today}.\nQuestion: ${text}`, schema: SCHEMA, maxTokens: 1000 }),
    loadCategorisedRows()
  ]);
  if (error === 'off') return { error: 'Ask Kosh needs a GEMINI_API_KEY in Vercel.' };
  if (error === 'limit') return { error: "Gemini's free-tier limit is reached. Try again in a minute." };
  if (error) return { error: "Couldn't reach Gemini just now. Try again." };
  if (!data?.understood) return { error: "That isn't something your transactions can answer. Try “How much did I spend on food last month?”" };
  return runQuery(data, rows, today);
}
