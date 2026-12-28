import { CATEGORIES } from './categories.js';
import { redis } from './redis.js';
import { sendAlert } from './whatsapp.js';

// The weekly summary the Kosh WhatsApp bot sends on Monday morning (from the daily run,
// api/daily-digest.js): last week, Monday to Sunday, against the week before. It goes out the way
// every alert does (lib/whatsapp.js): as a normal message if you wrote to the bot in the last day,
// through its own approved template (WHATSAPP_WEEKLY_TEMPLATE) if one is set, and otherwise it waits
// for your next message.

const SENT_KEY = 'dhan:wa:weekly'; // the Monday (IST) the last summary sent covered up to
const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const IST_MS = 5.5 * 3600 * 1000;
const DAY_MS = 864e5;
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise) => rupee.format(Math.round(paise / 100));
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayLabel = (date) => new Date(`${date}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const dateOf = (row) => `${row.ist.year}-${String(row.ist.month + 1).padStart(2, '0')}-${String(row.ist.day).padStart(2, '0')}`;

// The Monday (IST date) that starts the week `now` is in.
export function thisMonday(now = new Date()) {
  const ist = new Date(now.getTime() + IST_MS);
  const today = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
  return ymd(today - ((ist.getUTCDay() + 6) % 7) * DAY_MS);
}

// Last week's figures from the categorised rows (lib/statements.js loadCategorisedRows).
export function weeklySummary(rows, now = new Date()) {
  const monday = Date.parse(`${thisMonday(now)}T00:00:00Z`);
  const from = ymd(monday - 7 * DAY_MS);
  const to = ymd(monday - DAY_MS);
  const before = ymd(monday - 14 * DAY_MS);
  const week = rows.filter((row) => dateOf(row) >= from && dateOf(row) <= to);
  const earlier = rows.filter((row) => dateOf(row) >= before && dateOf(row) < from);
  const sum = (list) => list.reduce((total, row) => total + row.amountPaise, 0);
  const spending = week.filter((row) => row.spending);
  const byCategory = new Map();
  for (const row of spending) byCategory.set(row.category, (byCategory.get(row.category) ?? 0) + row.amountPaise);
  return {
    from,
    to,
    spentPaise: sum(spending),
    payments: spending.length,
    beforePaise: sum(earlier.filter((row) => row.spending)),
    hasBefore: earlier.length > 0,
    categories: [...byCategory].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, paise]) => ({ id, label: LABEL.get(id) ?? 'Other', paise })),
    biggest: spending.reduce((max, row) => (!max || row.amountPaise > max.amountPaise ? row : max), null),
    inPaise: sum(week.filter((row) => row.kind === 'credit' && !row.card)),
    investedPaise: sum(week.filter((row) => row.category === 'investments')),
    movedPaise: sum(week.filter((row) => row.category === 'self')),
    count: week.length
  };
}

export function weeklyText(rows, now = new Date()) {
  const w = weeklySummary(rows, now);
  const title = `*Your week: ${dayLabel(w.from)} – ${dayLabel(w.to)}*`;
  if (!w.count) return `${title}\nNo payments reached Kosh last week.`;
  const change = w.spentPaise - w.beforePaise;
  const against = !w.hasBefore ? '' : change === 0 ? ' · the same as the week before' : ` · ${money(Math.abs(change))} ${change > 0 ? 'more' : 'less'} than the week before`;
  const apart = [w.investedPaise ? `invested ${money(w.investedPaise)}` : null, w.movedPaise ? `moved between your own accounts ${money(w.movedPaise)}` : null].filter(Boolean);
  return [
    title,
    `Spent ${money(w.spentPaise)} in ${w.payments} payment${w.payments === 1 ? '' : 's'}${against}`,
    ...w.categories.map((c) => `• ${c.label}: ${money(c.paise)}`),
    w.biggest ? `Biggest: ${money(w.biggest.amountPaise)} · ${w.biggest.merchant}` : null,
    w.inPaise ? `Money in: ${money(w.inPaise)}` : null,
    apart.length ? `Not counted as spending: ${apart.join(', ')}` : null
  ].filter(Boolean).join('\n');
}

// Send last week's summary once: on a Monday (IST), or any day when forced. Returns how it went:
// 'sent', 'template', 'queued', 'off' (the bot isn't set up), 'done' (already sent) or 'not-monday'.
export async function sendWeekly(rows, { now = new Date(), force = false } = {}) {
  const monday = thisMonday(now);
  const isMonday = new Date(now.getTime() + IST_MS).getUTCDay() === 1;
  if (!force && !isMonday) return 'not-monday';
  if (!force && (await redis(['GET', SENT_KEY])).result === monday) return 'done';
  // Its own template (WHATSAPP_WEEKLY_TEMPLATE) or none: the alert template's wording is about
  // international funds, and the summary once went out under it.
  const how = await sendAlert(weeklyText(rows, now), {
    now: now.getTime(),
    template: process.env.WHATSAPP_WEEKLY_TEMPLATE || null,
    language: process.env.WHATSAPP_WEEKLY_TEMPLATE_LANG || process.env.WHATSAPP_ALERT_TEMPLATE_LANG
  });
  if (how !== 'off') await redis(['SET', SENT_KEY, monday]);
  return how;
}
