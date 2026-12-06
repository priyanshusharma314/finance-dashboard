import { CATEGORIES, KEPT_APART } from './categories.js';
import { askGemini } from './gemini.js';
import { redis } from './redis.js';

// Last month in a few lines, for the daily email on the 1st. The figures are worked out here; Gemini
// (when a key is set) only turns them into two or three sentences. It is sent category totals for
// the last two months and nothing else: no merchants, dates or accounts. Cached per month.

const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const rupees = (paise) => Math.round(paise / 100);

const SCHEMA = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] };
const SYSTEM = `You write a short monthly spending recap for someone's personal budget email, in Indian English, amounts in rupees with Indian digit grouping (e.g. ₹1,25,000).
You get last month's spending by category and the month before's. Write 2 or 3 plain sentences: how total spending compares, and the one or two category changes that explain it.
Use only the figures given. No advice, no judgement, no greetings, no emojis.`;

// From the summary's six-month series: last month vs the month before, by category.
export function recapFigures(summary) {
  const [before, last] = summary.monthly.slice(-3, -1);
  if (!last || !before) return null;
  const ids = new Set([...Object.keys(last.categories ?? {}), ...Object.keys(before.categories ?? {})].filter((id) => !KEPT_APART.has(id)));
  const rows = [...ids].map((id) => ({ id, label: LABEL.get(id) ?? 'Other', paise: last.categories?.[id] ?? 0, prevPaise: before.categories?.[id] ?? 0 }))
    .sort((a, b) => b.paise - a.paise);
  const [year, month] = last.month.split('-').map(Number);
  return { month: last.month, label: `${MONTHS[month - 1]} ${year}`, totalPaise: last.spentPaise, prevPaise: before.spentPaise, rows };
}

export async function monthlyRecap(summary) {
  const figures = recapFigures(summary);
  if (!figures || !figures.totalPaise) return null;
  const key = `dhan:recap:${figures.month}`;
  const cached = (await redis(['GET', key])).result;
  if (cached) return { ...figures, text: cached };
  const input = JSON.stringify({
    month: figures.label,
    total: rupees(figures.totalPaise),
    previous_total: rupees(figures.prevPaise),
    categories: figures.rows.map((r) => ({ name: r.label, amount: rupees(r.paise), previous: rupees(r.prevPaise) }))
  });
  const { data, error } = await askGemini({ system: SYSTEM, input, schema: SCHEMA, maxTokens: 600 });
  const text = !error && typeof data?.summary === 'string' ? data.summary.replace(/\s+/g, ' ').trim().slice(0, 600) : null;
  if (text) await redis(['SET', key, text, 'EX', String(40 * 86400)]);
  return { ...figures, text };
}
