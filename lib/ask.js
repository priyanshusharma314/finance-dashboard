import { CATEGORIES } from './categories.js';
import { askGemini } from './gemini.js';
import { loadCategorisedRows } from './statements.js';

// Questions in plain words, for Ask Kosh on the dashboard and the WhatsApp bot (both via lib/bot.js).
// route(): Gemini sees only the question and today's date and says how to answer it; for a payments
// question it returns a lookup (what to measure, which category / merchant / account, which dates),
// which runQuery() runs here, on your own data.
// answerFromFigures(): the one call that sends your figures (a digest), for questions nothing else covers.

const CATEGORY_IDS = CATEGORIES.map((c) => c.id);
const METRICS = ['spent', 'received', 'count', 'biggest', 'list'];
const GROUPS = ['none', 'month', 'category', 'merchant'];
const MAX_QUESTION = 300;

const LOOKUP_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    metric: { type: 'string', enum: METRICS },
    group_by: { type: 'string', enum: GROUPS },
    category: { type: 'string', enum: ['any', ...CATEGORY_IDS] },
    merchant: { type: 'string' },
    account: { type: 'string', enum: ['any', 'card', 'bank'] },
    from: { type: 'string' },
    to: { type: 'string' }
  },
  required: ['title', 'metric', 'group_by', 'category', 'merchant', 'account', 'from', 'to']
};

// The lookup's fields, as described to Gemini.
const LOOKUP_FIELDS = `- metric: "spent" (total paid out), "received" (total money in), "count" (number of payments), "biggest" (the largest payments), "list" (the payments themselves).
- group_by: "month", "category" or "merchant" when the question compares or ranks them ("which month", "where does my money go", "top shops"); otherwise "none".
- category: one of ${CATEGORY_IDS.join(', ')}, or "any". food = eating out and food delivery; groceries = Blinkit, Zepto, supermarkets; travel = cabs, trains, flights, fuel; investments = SIPs, mutual funds, stocks; transfers = money sent to people (counts as spending); self = money moved between their own accounts or taken out as cash (not spending).
- merchant: a shop or company name the question names (e.g. "Uber", "Swiggy"), as it would appear in a bank alert, upper-case; "" if none.
- account: "card" for credit cards, "bank" for bank accounts, "any" otherwise.
- from / to: the date range as YYYY-MM-DD, inclusive, worked out from today's date. "This month" = first of this month to today. "Last month" = that whole calendar month. "This year" = 1 January to today. No time given: the last 12 months.
- title: the lookup restated in a few words, e.g. "Uber spending, October 2026".`;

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
    // Spending questions skip card bills, investments and self transfers unless asked about by name.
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

const GEMINI_ERRORS = { off: 'Ask Kosh needs a GEMINI_API_KEY in Vercel.', limit: "Gemini's free-tier limit is reached. Try again in a minute." };

// Gemini's free tier is sometimes busy, and now and then sends a reply that is cut off or doesn't fit
// the question. A second try usually works, so each call here gets one: when the request failed in
// a way that passes (`busy`, `reply`), or when `usable` says the reply can't be acted on.
// Failures are logged with Gemini's own status line, which describes the request, not its contents.
async function askTwice(gemini, request, usable, wait = 400) {
  let result;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    result = await gemini(request);
    if (result.error && result.error !== 'off') console.error(`Ask Kosh: Gemini ${result.error} (try ${attempt})`, result.detail ?? '');
    const again = result.error ? result.error === 'busy' || result.error === 'reply' : !usable(result.data);
    if (!again || attempt === 2) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return result;
}

const todayLine = (now) => `Today is ${new Intl.DateTimeFormat('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' }).format(now)}, ${istDay(now.getTime())}.`;

// The router: one Gemini call decides how a free-form question should
// be answered. `topics` are the bot's ready answers as [{ id, about }]. Only the question and
// today's date are sent here. Returns one of
//   { kind: 'topic', topic, scope, direction, period }   one of the bot's ready answers
//   { kind: 'lookup', result }                            a transactions lookup (runQuery)
//   { kind: 'general', answer }                           general knowledge, no data needed
//   { kind: 'figures' }                                   needs their figures as a whole (answerFromFigures)
//   { kind: 'add', add: { direction, amount, payee, date, account, category } }   a payment to record (lib/bot.js)
//   { kind: 'undo' }                                      take back the payment just added
//   { kind: 'advice' } | { kind: 'unknown' } | { error, reason }
export async function route(question, now = new Date(), { topics = [], gemini = askGemini, loadRows = loadCategorisedRows, wait = 400 } = {}) {
  const text = String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUESTION);
  const ids = topics.map((t) => t.id);
  const schema = {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['topic', 'lookup', 'figures', 'general', 'advice', 'add', 'undo', 'unknown'] },
      topic: { type: 'string', enum: ['none', ...ids] },
      scope: { type: 'string', enum: ['any', 'funds', 'stocks'] },
      direction: { type: 'string', enum: ['best', 'worst'] },
      period: { type: 'string', enum: ['overall', 'today'] },
      answer: { type: 'string' },
      add_direction: { type: 'string', enum: ['out', 'in'] },
      add_amount: { type: 'number' },
      add_payee: { type: 'string' },
      add_date: { type: 'string' },
      add_account: { type: 'string' },
      add_category: { type: 'string', enum: ['auto', ...CATEGORY_IDS] },
      ...LOOKUP_SCHEMA.properties
    },
    required: ['kind', 'topic', 'scope', 'direction', 'period', 'answer', 'add_direction', 'add_amount', 'add_payee', 'add_date', 'add_account', 'add_category', ...LOOKUP_SCHEMA.required]
  };
  const system = `You route questions sent to Kosh, one person's own money app in India, on WhatsApp. You never see their data: the app holds it and writes the reply. Choose "kind":
- "topic": one of the app's ready answers fits. Set "topic" to its id:
${topics.map((t) => `  ${t.id}: ${t.about}`).join('\n')}
  With "rank" and "holdings" also set scope ("funds" = mutual funds and ETFs, "stocks" = shares, "any") and, for "rank", direction ("best" or "worst") and period ("today" for the latest trading day's move, otherwise "overall"). With "spent", period "today" means today only.
- "lookup": a question about their bank and card payments that names a past period, a category, a shop or an account ("food last month", "biggest payments this week", "how much did Uber cost me this year"). Fill the lookup fields:
${LOOKUP_FIELDS}
- "general": needs none of their data: what a term means, how something works (PPF, EPF, XIRR, capital gains tax, credit card billing), a sum to work out, or any other general knowledge. Write the reply in "answer": correct, plain words, at most 90 words, plain text with no headings or tables. Describe rules and facts only; never say to buy, sell or hold any particular fund, share or other investment.
- "advice": asks what they personally should buy, sell, hold or invest in, or asks for a price prediction.
- "figures": about their own money, but no single topic or lookup answers it: comparing or combining figures ("am I saving more than last year?", "can I afford a 2 lakh trip?", "how long until my loan is cleared if I pay 5,000 more?"), a projection or what-if ("what will my net worth be in 10 years if I keep saving at this pace?"), a judgement on how they are doing, a summary of their finances.
- "add": not a question: they are telling you about a payment they made or money they received, so that it gets recorded ("spent 250 on chai", "paid 1200 cash to the tailor yesterday", "got 500 from a friend", "add 300 auto fare"). Set add_direction ("out" for paid or spent, "in" for received), add_amount in rupees as a number ("2k" is 2000, "1.5 lakh" is 150000), add_payee (who it was to or from, or what it was for, in their words, at most five words, "" if they didn't say), add_date (YYYY-MM-DD: today's date unless they name another day), add_account (the bank or card they named with any digits they gave, like "hdfc", "axis card" or "sbi 1234"; "cash" when they say cash or name nothing) and add_category (one of the ids only when they say what kind of spending it was; otherwise "auto"). Asking how much they spent is never "add".
- "undo": asks to take back or remove the payment they just added ("undo", "remove that", "delete the last one I added").
- "unknown": none of the above.
Prefer "topic" when one fits, the question names no past period, category or shop, and it asks for nothing beyond what that ready answer shows; a projection, a what-if, a comparison or a judgement is "figures" even when it names a topic. A greeting is topic "help". Fields that don't apply: topic "none", scope "any", direction "best", period "overall", answer "", add_direction "out", add_amount 0, add_payee "", add_date "", add_account "", add_category "auto", and the lookup fields at their empty values.`;
  // A reply to act on: a known topic, a lookup, a general answer with words in it, figures or advice.
  // "unknown" is rare enough (a general answer covers most things) that it earns a second opinion.
  const usable = (d) => (d?.kind === 'topic' ? ids.includes(d.topic) : d?.kind === 'general' ? Boolean(String(d.answer ?? '').trim()) : d?.kind === 'add' ? Number(d.add_amount) > 0 : ['lookup', 'figures', 'advice', 'undo'].includes(d?.kind));
  const [{ data, error }, rows] = await Promise.all([
    askTwice(gemini, { system, input: `${todayLine(now)}\nQuestion: ${text}`, schema, maxTokens: 1500, timeoutMs: 12_000 }, usable, wait),
    loadRows().catch(() => [])
  ]);
  if (error) return { error: GEMINI_ERRORS[error] ?? "Couldn't reach Gemini just now.", reason: error };
  if (data?.kind === 'topic' && ids.includes(data.topic)) return { kind: 'topic', topic: data.topic, scope: data.scope, direction: data.direction, period: data.period };
  if (data?.kind === 'lookup') return { kind: 'lookup', result: runQuery(data, rows, istDay(now.getTime())) };
  if (data?.kind === 'general' && String(data.answer ?? '').trim()) return { kind: 'general', answer: String(data.answer).trim().slice(0, 900) };
  if (data?.kind === 'advice') return { kind: 'advice' };
  if (data?.kind === 'figures') return { kind: 'figures' };
  if (data?.kind === 'add' && Number(data.add_amount) > 0) return { kind: 'add', add: { direction: data.add_direction === 'in' ? 'in' : 'out', amount: Number(data.add_amount), payee: String(data.add_payee ?? ''), date: String(data.add_date ?? ''), account: String(data.add_account ?? ''), category: String(data.add_category ?? 'auto') } };
  if (data?.kind === 'undo') return { kind: 'undo' };
  return { kind: 'unknown' };
}

// A question no ready answer covers, answered by Gemini from a digest of the person's figures
// (lib/bot.js digestOf: totals and names of funds, shops and banks; no account numbers, no payer or
// employer names). Unlike everything else here this sends their figures, so the bot only calls it
// when sharing is on. Returns { answer } | { missing } (what the figures lack) | { error, reason }.
export async function answerFromFigures(question, digest, now = new Date(), { gemini = askGemini, wait = 400 } = {}) {
  const text = String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUESTION);
  const system = `You answer one person's question about their own money for Kosh, their personal finance app in India, on WhatsApp. Their figures follow as JSON; amounts are rupees.
- Answer only from these figures, plain arithmetic and well-known general facts. Name the figures you used.
- At most 120 words. WhatsApp text: *bold* for the headline, "• " for list items, no tables or headings. Write rupees as ₹ with Indian digit grouping (₹1,25,000).
- You may say what the figures show: a trend, a comparison, a budget running over, how long something would take at the current pace.
- For a projection or what-if, work it out from their own pace (say which months you averaged) and show the steps briefly. Give the result with no investment growth first. You may add one more line at a stated yearly rate, labelled as an assumption and not a forecast. Say what the projection leaves out (pay rises, inflation, loans ending).
- Never tell them to buy, sell or hold any particular investment, never recommend a financial product, and never predict what prices or returns will be. If the question asks for that, give the relevant figures and say the choice is theirs.
- If the figures can't answer the question, set "answered" to false and say in "answer", in one sentence, what is missing.`;
  const { data, error } = await askTwice(gemini, {
    system,
    input: `${todayLine(now)}\nFigures: ${JSON.stringify(digest)}\nQuestion: ${text}`,
    schema: { type: 'object', properties: { answered: { type: 'boolean' }, answer: { type: 'string' } }, required: ['answered', 'answer'] },
    maxTokens: 1500,
    timeoutMs: 15_000
  }, (d) => Boolean(String(d?.answer ?? '').trim()), wait);
  if (error) return { error: GEMINI_ERRORS[error] ?? "Couldn't reach Gemini just now.", reason: error };
  const answer = String(data?.answer ?? '').trim().slice(0, 1500);
  if (!answer) return { error: "Gemini didn't give an answer.", reason: 'reply' };
  return data.answered ? { answer } : { missing: answer };
}
