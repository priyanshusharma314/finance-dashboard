import { CATEGORY_IDS, KEPT_APART } from './categories.js';
import { redis } from './redis.js';

// Monthly budgets per spending category. Each starts as a suggestion (your average over the last
// three full months, rounded up to ₹500) and you can change it; only changed ones are stored, in the
// hash dhan:budgets (category -> paise).
// Pace: by day d of an n-day month you'd usually have spent budget × d / n. More than 25% over that
// (and past a third of the budget, so a couple of early payments don't count) is "fast"; over the
// budget is "over". Rent, bills and subscriptions are paid in one go, so only "over" applies to them.

const BUDGETS_KEY = 'dhan:budgets';
const ROUND_PAISE = 500_00;
const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const ONE_GO = new Set(['rent', 'bills', 'subscriptions']);

export async function loadBudgets() {
  const flat = (await redis(['HGETALL', BUDGETS_KEY])).result ?? [];
  const budgets = new Map();
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const paise = Number(flat[i + 1]);
    if (CATEGORY_IDS.has(flat[i]) && Number.isSafeInteger(paise) && paise > 0) budgets.set(flat[i], paise);
  }
  return budgets;
}

export function budgetsOf(summary, overrides = new Map(), now = new Date()) {
  const months = summary.monthly ?? [];
  const current = months.find((m) => m.current);
  if (!current) return [];
  const full = months.filter((m) => !m.current && m.spentPaise > 0).slice(-3);
  const ist = new Date(new Date(now).getTime() + IST_OFFSET_MS);
  const day = ist.getUTCDate();
  const days = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 0)).getUTCDate();
  const ids = new Set([...Object.keys(current.categories), ...full.flatMap((m) => Object.keys(m.categories)), ...overrides.keys()]);
  const list = [];
  for (const id of ids) {
    if (!CATEGORY_IDS.has(id) || KEPT_APART.has(id)) continue;
    const average = full.length ? full.reduce((s, m) => s + (m.categories[id] ?? 0), 0) / full.length : 0;
    const suggestedPaise = average > 0 ? Math.ceil(average / ROUND_PAISE) * ROUND_PAISE : null;
    const budgetPaise = overrides.get(id) ?? suggestedPaise;
    if (!budgetPaise) continue;
    const spentPaise = current.categories[id] ?? 0;
    const expectedPaise = Math.round((budgetPaise * day) / days);
    const status = spentPaise > budgetPaise ? 'over' : !ONE_GO.has(id) && spentPaise > expectedPaise * 1.25 && spentPaise > budgetPaise * 0.35 ? 'fast' : 'ok';
    list.push({ id, budgetPaise, suggestedPaise, custom: overrides.has(id), spentPaise, expectedPaise, status, basedOn: full.length });
  }
  return list.sort((a, b) => b.spentPaise - a.spentPaise);
}

// { category, monthlyPaise } sets a budget; monthlyPaise null goes back to the suggestion.
export async function setBudget(body) {
  const id = String(body.category ?? '');
  if (!CATEGORY_IDS.has(id) || KEPT_APART.has(id)) return { error: 'Pick a spending category.' };
  if (body.monthlyPaise === null || body.monthlyPaise === undefined || body.monthlyPaise === '') {
    await redis(['HDEL', BUDGETS_KEY, id]);
    return { ok: true, message: 'Back to the suggested budget.' };
  }
  const paise = Math.round(Number(body.monthlyPaise));
  if (!Number.isSafeInteger(paise) || paise < 100_00 || paise > 1_00_00_000_00) return { error: 'Enter a monthly amount between ₹100 and ₹1 crore.' };
  await redis(['HSET', BUDGETS_KEY, id, String(paise)]);
  return { ok: true, message: 'Budget saved.' };
}
