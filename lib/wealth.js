import crypto from 'node:crypto';
import { GOAL_TRACKS } from './goals.js';
import { redis } from './redis.js';

// PPF and loans: the two things Kosh can't read from alerts alone, so you set each up once on the
// dashboard and Kosh works the rest out month by month.
//   dhan:ppf    { balancePaise, balanceOn (a 31 March), openedOn (YYYY-MM), ratePct, deposits: [{ id, date, paise }] }
//               Deposits after balanceOn also come from bank SMS whose merchant says PPF.
//   dhan:loans  id -> { id, lender, kind, outstandingPaise, asOf, ratePct, emiPaise, emiDay }
//               Each EMI after asOf is split into interest and principal on the reducing balance, and
//               ticked off when a debit of that amount shows up within a few days of the EMI date.
//   dhan:assets id -> { id, name, kind, valuePaise, asOf }: anything else you own (a fixed deposit, gold,
//               property). Kosh can't see these, so the value stays as entered until you change it.
//   dhan:cash   { balancePaise, at }: the cash you had in hand when you last counted it. Cash payments
//               you add after that take from it and cash taken out of the bank adds to it (lib/summary.js).
//   dhan:goals  id -> { id, name, targetPaise, by, track, savedPaise, createdOn }: savings goals. How far
//               along each is comes from lib/goals.js, which the dashboard and the bot share.
// Net worth snapshots (the daily cron, api/daily-digest.js) go to dhan:networth: IST date -> totals.

const PPF_KEY = 'dhan:ppf';
const LOANS_KEY = 'dhan:loans';
const NET_WORTH_KEY = 'dhan:networth';
const ASSETS_KEY = 'dhan:assets';
const CASH_KEY = 'dhan:cash';
const GOALS_KEY = 'dhan:goals';
export const PPF_RATE_PCT = 7.1; // set by the government each quarter; editable on the dashboard
export const PPF_YEARLY_LIMIT_PAISE = 15000000; // ₹1.5 lakh a financial year
const DAY = 864e5;
const PPF_SMS = /\b(?:PPF|PUBLIC PROVIDENT)/i;

export const LOAN_ID = /^loan:[a-f0-9]{12}$/;
export const ASSET_ID = /^asset:[a-f0-9]{12}$/;
export const GOAL_ID = /^goal:[a-f0-9]{12}$/;
export const ASSET_KINDS = new Set(['fd', 'gold', 'property', 'vehicle', 'savings', 'other']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const istToday = (now) => new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const istDay = (iso) => new Date(Date.parse(iso) + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const daysBetween = (a, b) => (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY;
const fyStart = (date) => (Number(date.slice(5, 7)) >= 4 ? Number(date.slice(0, 4)) : Number(date.slice(0, 4)) - 1);
export const fyLabel = (start) => `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
const lastDay = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate(); // month 1-12
const ymd = (year, month, day) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
// The EMI date in a month: emiDay, or the month's last day when it's shorter.
const emiDate = (year, month, emiDay) => ymd(year, month, Math.min(emiDay, lastDay(year, month)));
const nextMonth = (year, month) => (month === 12 ? [year + 1, 1] : [year, month + 1]);
// Principal repaid by one EMI. Rounding leaves a few paise after the last EMI; banks fold that in.
const principalOf = (balance, emi, interest) => (balance - (emi - interest) < emi * 0.01 ? balance : Math.min(balance, emi - interest));

// ---------- PPF

export const ppfFromSms = (rows) => rows
  .filter((tx) => tx.kind === 'debit' && Number.isFinite(tx.amountPaise) && PPF_SMS.test(String(tx.merchant ?? '')))
  .map((tx) => ({ id: `sms:${tx.id}`, date: istDay(tx.receivedAt), paise: tx.amountPaise, source: 'sms' }));
// The 31 March just before a date's financial year: where a PPF opened in that year starts from ₹0.
const march31Before = (date) => `${fyStart(date)}-03-31`;
// A PPF you haven't set up, opened by the first deposit Kosh sees: it starts from ₹0 and counts every
// PPF transfer from there. Set it up on the dashboard if it held money before.
const newPpf = (firstDate) => ({ balancePaise: 0, balanceOn: march31Before(firstDate), openedOn: firstDate.slice(0, 7), ratePct: PPF_RATE_PCT, deposits: [], auto: true });

// Interest on PPF is worked out monthly on the lowest balance between the 5th and the month's end
// (so a deposit by the 5th earns that month) and credited on 31 March. This follows that rule from
// the 31 March balance you entered; the current month isn't counted until it ends.
export function ppfStatus(ppf, rows = [], now = new Date()) {
  if (!ppf) return null;
  const today = istToday(now);
  const fromSms = ppfFromSms(rows);
  const deposits = [...(ppf.deposits ?? []).map((d) => ({ ...d, source: 'manual' })), ...fromSms]
    .filter((d) => d.date > ppf.balanceOn && d.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  const rate = (ppf.ratePct ?? PPF_RATE_PCT) / 100;

  let balance = ppf.balancePaise;
  const years = [];
  let accruedPaise = 0;
  const currentFy = fyStart(today);
  for (let start = fyStart(ppf.balanceOn) + 1; start <= currentFy; start++) {
    let interest = 0;
    let [year, month] = [start, 4];
    for (let i = 0; i < 12; i++, [year, month] = nextMonth(year, month)) {
      const monthStart = ymd(year, month, 1);
      if (monthStart > today) break;
      const inMonth = deposits.filter((d) => d.date.slice(0, 7) === monthStart.slice(0, 7));
      balance += inMonth.filter((d) => Number(d.date.slice(8)) <= 5).reduce((s, d) => s + d.paise, 0);
      if (ymd(year, month, lastDay(year, month)) < today) interest += (balance * rate) / 12;
      balance += inMonth.filter((d) => Number(d.date.slice(8)) > 5).reduce((s, d) => s + d.paise, 0);
    }
    const ended = `${start + 1}-03-31` < today;
    if (ended) {
      balance += Math.round(interest);
      years.push({ fy: fyLabel(start), interestPaise: Math.round(interest), estimated: true });
    } else accruedPaise = Math.round(interest);
  }

  const thisFy = deposits.filter((d) => fyStart(d.date) === currentFy);
  const depositedThisFyPaise = thisFy.reduce((s, d) => s + d.paise, 0);
  const opened = ppf.openedOn ? Number(ppf.openedOn.slice(0, 4)) - (Number(ppf.openedOn.slice(5, 7)) >= 4 ? 0 : 1) : null;
  return {
    balancePaise: balance,
    accruedPaise,
    balanceOn: ppf.balanceOn,
    balanceOnPaise: ppf.balancePaise, // the 31 March figure as entered, for editing
    ratePct: ppf.ratePct ?? PPF_RATE_PCT,
    fy: fyLabel(currentFy),
    depositedThisFyPaise,
    roomLeftPaise: Math.max(0, PPF_YEARLY_LIMIT_PAISE - depositedThisFyPaise),
    deposits: thisFy.slice(-6).reverse(),
    manualDeposits: (ppf.deposits ?? []).map((d) => ({ id: d.id, date: d.date, paise: d.paise })),
    years,
    openedOn: ppf.openedOn ?? null,
    // Matures after 15 full financial years from the end of the year it was opened in.
    maturesOn: opened === null ? null : `${opened + 16}-04-01`
  };
}

// ---------- Loans

// Splits each EMI after asOf into interest (a month's interest on what's still owed) and principal,
// ticks it off when a matching debit is seen, then plays the rest forward to the last EMI.
export function loanStatus(loan, rows = [], now = new Date()) {
  const today = istToday(now);
  const r = loan.ratePct / 1200;
  const debits = rows.filter((tx) => tx.kind === 'debit' && Number.isFinite(tx.amountPaise) && Math.abs(tx.amountPaise - loan.emiPaise) <= 100)
    .map((tx) => ({ id: tx.id, date: istDay(tx.receivedAt) }));
  const used = new Set();

  let balance = loan.outstandingPaise;
  const paid = [];
  let [year, month] = [Number(loan.asOf.slice(0, 4)), Number(loan.asOf.slice(5, 7))];
  if (emiDate(year, month, loan.emiDay) <= loan.asOf) [year, month] = nextMonth(year, month);
  for (let date = emiDate(year, month, loan.emiDay); date <= today && balance > 0; [year, month] = nextMonth(year, month), date = emiDate(year, month, loan.emiDay)) {
    const interest = Math.round(balance * r);
    const principal = principalOf(balance, loan.emiPaise, interest);
    const match = debits.find((d) => !used.has(d.id) && daysBetween(d.date, date) >= -3 && daysBetween(d.date, date) <= 5);
    if (match) used.add(match.id);
    // An EMI from the last few days may not have an SMS yet; it's still counted (auto-debit).
    paid.push({ date, interestPaise: interest, principalPaise: principal, seen: Boolean(match) });
    balance -= principal;
  }

  // The rest of the schedule, to the last (smaller) EMI.
  let left = 0;
  let interestLeft = 0;
  let lastDate = null;
  let rest = balance;
  let [y, m] = [year, month];
  const covers = loan.emiPaise > Math.round(balance * r);
  while (covers && rest > 0 && left < 600) {
    const interest = Math.round(rest * r);
    rest -= principalOf(rest, loan.emiPaise, interest);
    interestLeft += interest;
    left++;
    lastDate = emiDate(y, m, loan.emiDay);
    [y, m] = nextMonth(y, m);
  }
  const fy = fyStart(today);
  const thisFy = paid.filter((p) => fyStart(p.date) === fy);
  return {
    id: loan.id,
    lender: loan.lender,
    kind: loan.kind,
    ratePct: loan.ratePct,
    emiPaise: loan.emiPaise,
    emiDay: loan.emiDay,
    asOf: loan.asOf,
    asOfOutstandingPaise: loan.outstandingPaise, // as entered, for editing
    outstandingPaise: Math.max(0, balance),
    closed: balance <= 0,
    nextEmiOn: balance > 0 ? emiDate(year, month, loan.emiDay) : null,
    emisLeft: covers ? left : null,
    lastEmiOn: lastDate,
    interestLeftPaise: covers ? interestLeft : null,
    paidSinceAsOf: { count: paid.length, interestPaise: paid.reduce((s, p) => s + p.interestPaise, 0), principalPaise: paid.reduce((s, p) => s + p.principalPaise, 0) },
    interestThisFyPaise: thisFy.reduce((s, p) => s + p.interestPaise, 0),
    recent: paid.slice(-3).reverse(),
    warning: covers ? null : "The EMI doesn't cover a month's interest. Check the rate and EMI."
  };
}

// ---------- Storage

export async function loadWealthState() {
  const [ppf, loans, worth, assets, cash, goals] = await Promise.all([redis(['GET', PPF_KEY]), redis(['HGETALL', LOANS_KEY]), redis(['HGETALL', NET_WORTH_KEY]), redis(['HGETALL', ASSETS_KEY]), redis(['GET', CASH_KEY]), redis(['HGETALL', GOALS_KEY]).catch(() => ({}))]);
  const pairs = (flat) => { const out = []; for (let i = 0; i + 1 < (flat ?? []).length; i += 2) { try { out.push([flat[i], JSON.parse(flat[i + 1])]); } catch { /* skip */ } } return out; };
  let ppfState = null;
  try { ppfState = ppf.result ? JSON.parse(ppf.result) : null; } catch { /* treat as not set up */ }
  let cashState = null;
  try { const c = cash.result ? JSON.parse(cash.result) : null; cashState = c && Number.isFinite(c.balancePaise) && typeof c.at === 'string' ? { balancePaise: c.balancePaise, at: c.at } : null; } catch { /* treat as not kept */ }
  return {
    ppf: ppfState,
    loans: pairs(loans.result).map(([, v]) => v),
    assets: pairs(assets.result).map(([, v]) => v).filter((a) => a && ASSET_ID.test(String(a.id)) && Number.isFinite(a.valuePaise)),
    cash: cashState,
    goals: pairs(goals.result).map(([, v]) => v).filter((g) => g && GOAL_ID.test(String(g.id)) && Number.isFinite(g.targetPaise) && g.targetPaise > 0),
    netWorthHistory: pairs(worth.result).map(([date, v]) => ({ date, ...v })).sort((a, b) => a.date.localeCompare(b.date))
  };
}

// Nightly snapshots, oldest first, for the line behind the net worth figure: about a year of them.
export function netWorthSeries(history, limit = 370) {
  return history
    .filter((h) => DATE.test(h.date) && Number.isFinite(h.totalPaise))
    .slice(-limit)
    .map((h) => ({ date: h.date, totalPaise: h.totalPaise }));
}

export function wealthOf(state, rows, now = new Date()) {
  let ppf = null;
  try {
    const first = ppfFromSms(rows).map((d) => d.date).sort()[0];
    const source = state.ppf ?? (first ? newPpf(first) : null);
    ppf = ppfStatus(source, rows, now);
    if (ppf && source.auto) Object.assign(ppf, { auto: true, startedOn: first });
  } catch (error) { console.error('PPF failed:', error.message); }
  const loans = state.loans.flatMap((loan) => {
    try { return [loanStatus(loan, rows, now)]; } catch (error) { console.error('Loan failed:', error.message); return []; }
  });
  const otherAssets = (state.assets ?? []).map((a) => ({ id: a.id, name: a.name, kind: ASSET_KINDS.has(a.kind) ? a.kind : 'other', valuePaise: a.valuePaise, asOf: a.asOf ?? null }))
    .sort((a, b) => b.valuePaise - a.valuePaise);
  // Goals go out as stored; lib/goals.js works out the progress where the net worth is known.
  const goals = (state.goals ?? []).map((g) => ({ id: g.id, name: String(g.name ?? 'Goal'), targetPaise: g.targetPaise, by: DATE.test(String(g.by ?? '')) ? g.by : null, track: GOAL_TRACKS.includes(g.track) ? g.track : 'manual', savedPaise: Number.isFinite(g.savedPaise) ? g.savedPaise : 0, createdOn: g.createdOn ?? null }));
  return { ppf, loans, otherAssets, goals, netWorthHistory: netWorthSeries(state.netWorthHistory) };
}

// ---------- Changes from the dashboard (validated here)

const paiseOf = (value, { min = 1, max = 1e12 } = {}) => {
  const paise = Math.round(Number(value));
  return Number.isFinite(paise) && paise >= min && paise <= max ? paise : null;
};

export async function setPpf(body) {
  const balancePaise = paiseOf(body.balancePaise, { min: 0 });
  const balanceOn = String(body.balanceOn ?? '');
  const openedOn = String(body.openedOn ?? '');
  const ratePct = body.ratePct === undefined || body.ratePct === '' ? PPF_RATE_PCT : Number(body.ratePct);
  if (balancePaise === null) return { error: 'Enter the balance.' };
  if (!/^\d{4}-03-31$/.test(balanceOn)) return { error: 'The balance must be as on a 31 March.' };
  if (openedOn && !/^\d{4}-\d{2}$/.test(openedOn)) return { error: 'Enter when the account was opened as a month.' };
  if (!(ratePct > 0 && ratePct < 20)) return { error: 'Enter a sensible interest rate.' };
  const current = (await loadWealthState()).ppf;
  await redis(['SET', PPF_KEY, JSON.stringify({ balancePaise, balanceOn, openedOn: openedOn || null, ratePct, deposits: current?.deposits ?? [] })]);
  return { ok: true, message: 'Saved your PPF.' };
}

export async function addPpfDeposit(body) {
  const paise = paiseOf(body.paise, { max: PPF_YEARLY_LIMIT_PAISE });
  const date = String(body.date ?? '');
  if (paise === null) return { error: 'Enter the amount (up to ₹1.5 lakh).' };
  if (!DATE.test(date)) return { error: 'Pick the date.' };
  // No PPF yet: the deposit opens one from ₹0 (body.startOn and openedOn keep earlier SMS deposits in).
  const startOn = /^\d{4}-03-31$/.test(String(body.startOn ?? '')) && body.startOn < date ? body.startOn : null;
  const openedOn = /^\d{4}-\d{2}$/.test(String(body.openedOn ?? '')) && body.openedOn <= date.slice(0, 7) ? body.openedOn : null;
  const current = (await loadWealthState()).ppf ?? { ...newPpf(date), ...(startOn ? { balanceOn: startOn } : {}), ...(openedOn ? { openedOn } : {}), auto: undefined };
  if (date <= current.balanceOn) return { error: `Pick a date after ${current.balanceOn}.` };
  const deposit = { id: `dep:${crypto.randomBytes(6).toString('hex')}`, date, paise };
  await redis(['SET', PPF_KEY, JSON.stringify({ ...current, deposits: [...(current.deposits ?? []), deposit] })]);
  return { ok: true, message: 'Added the deposit.' };
}

export async function removePpfDeposit(id) {
  const current = (await loadWealthState()).ppf;
  if (!current || !/^dep:[a-f0-9]{12}$/.test(String(id ?? ''))) return { error: 'Say which deposit.' };
  await redis(['SET', PPF_KEY, JSON.stringify({ ...current, deposits: (current.deposits ?? []).filter((d) => d.id !== id) })]);
  return { ok: true };
}

export async function removePpf() {
  await redis(['DEL', PPF_KEY]);
  return { ok: true };
}

const LOAN_KINDS = new Set(['personal', 'home', 'car', 'education', 'other']);
export async function setLoan(body) {
  const id = LOAN_ID.test(String(body.id ?? '')) ? body.id : `loan:${crypto.randomBytes(6).toString('hex')}`;
  const lender = String(body.lender ?? '').trim().slice(0, 40);
  const kind = LOAN_KINDS.has(body.kind) ? body.kind : 'other';
  const outstandingPaise = paiseOf(body.outstandingPaise);
  const emiPaise = paiseOf(body.emiPaise);
  const ratePct = Number(body.ratePct);
  const emiDay = Number(body.emiDay);
  const asOf = String(body.asOf ?? '');
  if (!lender) return { error: 'Enter the lender.' };
  if (outstandingPaise === null) return { error: 'Enter what you still owe.' };
  if (emiPaise === null) return { error: 'Enter the EMI.' };
  if (!(ratePct > 0 && ratePct < 60)) return { error: 'Enter the yearly interest rate.' };
  if (!(Number.isInteger(emiDay) && emiDay >= 1 && emiDay <= 31)) return { error: 'Enter the EMI day of the month (1–31).' };
  if (!DATE.test(asOf)) return { error: 'Enter the date the outstanding amount is as on.' };
  if (emiPaise <= Math.round(outstandingPaise * ratePct / 1200)) return { error: "That EMI doesn't cover a month's interest. Check the rate and EMI." };
  await redis(['HSET', LOANS_KEY, id, JSON.stringify({ id, lender, kind, outstandingPaise, asOf, ratePct, emiPaise, emiDay })]);
  return { ok: true, message: `Saved your ${lender} loan.` };
}

export async function removeLoan(id) {
  if (!LOAN_ID.test(String(id ?? ''))) return { error: 'Say which loan.' };
  await redis(['HDEL', LOANS_KEY, id]);
  return { ok: true };
}

// Anything else you own. The value is yours to keep current: Kosh shows when it was last set.
export async function setAsset(body, now = new Date()) {
  const id = ASSET_ID.test(String(body.id ?? '')) ? body.id : `asset:${crypto.randomBytes(6).toString('hex')}`;
  const name = String(body.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  const kind = ASSET_KINDS.has(body.kind) ? body.kind : 'other';
  const valuePaise = paiseOf(body.valuePaise, { max: 1e13 });
  const today = istToday(now);
  const asOf = body.asOf === undefined || body.asOf === null || body.asOf === '' ? today : String(body.asOf);
  if (name.length < 2) return { error: 'Give it a name.' };
  if (valuePaise === null) return { error: 'Enter what it is worth.' };
  if (!DATE.test(asOf) || Number.isNaN(Date.parse(`${asOf}T00:00:00Z`)) || asOf > today) return { error: 'Pick the date the value is as on (today or earlier).' };
  if (!ASSET_ID.test(String(body.id ?? '')) && Number((await redis(['HLEN', ASSETS_KEY]).catch(() => ({}))).result) >= 40) return { error: 'That is the most Kosh keeps. Remove one first.' };
  await redis(['HSET', ASSETS_KEY, id, JSON.stringify({ id, name, kind, valuePaise, asOf })]);
  return { ok: true, message: `Saved ${name}.` };
}

export async function removeAsset(id) {
  if (!ASSET_ID.test(String(id ?? ''))) return { error: 'Say which asset.' };
  await redis(['HDEL', ASSETS_KEY, id]);
  return { ok: true, message: 'Removed it.' };
}

// A savings goal: a target, an optional date to reach it by, and where its progress comes from.
const cleanName = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
const storedGoal = async (id) => {
  if (!GOAL_ID.test(String(id ?? ''))) return null;
  try { return JSON.parse((await redis(['HGET', GOALS_KEY, id])).result); } catch { return null; }
};
export async function setGoal(body, now = new Date()) {
  const existing = body.id === undefined || body.id === null || body.id === '' ? null : await storedGoal(body.id);
  if (body.id && !existing) return { error: 'Kosh can’t find that goal. Reload and try again.' };
  const id = existing?.id ?? `goal:${crypto.randomBytes(6).toString('hex')}`;
  const name = cleanName(body.name);
  const targetPaise = paiseOf(body.targetPaise, { min: 100, max: 1e13 });
  const track = GOAL_TRACKS.includes(body.track) ? body.track : 'manual';
  const today = istToday(now);
  const by = body.by === undefined || body.by === null || body.by === '' ? null : String(body.by);
  const savedPaise = track === 'manual' ? paiseOf(body.savedPaise === undefined || body.savedPaise === null || body.savedPaise === '' ? 0 : body.savedPaise, { min: 0, max: 1e13 }) : 0;
  if (name.length < 2) return { error: 'Give the goal a name.' };
  if (targetPaise === null) return { error: 'Enter the amount you are aiming for.' };
  if (by !== null && (!DATE.test(by) || Number.isNaN(Date.parse(`${by}T00:00:00Z`)) || by > '2100-12-31')) return { error: 'Pick the date to reach it by, or leave it empty.' };
  // A new goal needs a date still ahead; an old one may keep the date it has run past.
  if (by !== null && by <= today && by !== existing?.by) return { error: 'Pick a date after today, or leave it empty.' };
  if (savedPaise === null) return { error: 'Enter what you have set aside so far (0 if nothing yet).' };
  if (!existing && Number((await redis(['HLEN', GOALS_KEY]).catch(() => ({}))).result) >= 20) return { error: 'That is the most goals Kosh keeps. Remove one first.' };
  await redis(['HSET', GOALS_KEY, id, JSON.stringify({ id, name, targetPaise, by, track, savedPaise, createdOn: existing?.createdOn ?? today })]);
  return { ok: true, message: `Saved ${name}.` };
}

// Put money into a goal you keep by hand, or take some out (a negative amount).
export async function addToGoal(body) {
  const goal = await storedGoal(body.id);
  if (!goal) return { error: 'Say which goal.' };
  if (GOAL_TRACKS.includes(goal.track) && goal.track !== 'manual') return { error: 'Kosh keeps this goal current by itself.' };
  const paise = Math.round(Number(body.paise));
  if (!Number.isFinite(paise) || paise === 0 || Math.abs(paise) > 1e13) return { error: 'Enter the amount.' };
  const savedPaise = (Number.isFinite(goal.savedPaise) ? goal.savedPaise : 0) + paise;
  if (savedPaise < 0) return { error: 'That is more than the goal holds.' };
  if (savedPaise > 1e13) return { error: 'Enter a smaller amount.' };
  await redis(['HSET', GOALS_KEY, goal.id, JSON.stringify({ ...goal, savedPaise })]);
  const rupees = `₹${(Math.abs(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  return { ok: true, message: paise > 0 ? `Added ${rupees} to ${goal.name}.` : `Took ${rupees} out of ${goal.name}.` };
}

export async function removeGoal(id) {
  if (!GOAL_ID.test(String(id ?? ''))) return { error: 'Say which goal.' };
  await redis(['HDEL', GOALS_KEY, id]);
  return { ok: true, message: 'Removed the goal.' };
}

// The cash you have in hand right now. Setting it again starts the count afresh from this moment.
export async function setCash(body, now = new Date()) {
  const balancePaise = paiseOf(body.balancePaise, { min: 0, max: 1e10 });
  if (balancePaise === null) return { error: 'Enter the cash you have in hand.' };
  await redis(['SET', CASH_KEY, JSON.stringify({ balancePaise, at: now.toISOString() })]);
  return { ok: true, message: 'Saved your cash in hand.' };
}

export async function removeCash() {
  await redis(['DEL', CASH_KEY]);
  return { ok: true, message: 'Kosh no longer keeps a cash balance.' };
}

export async function saveNetWorth(snapshot, now = new Date()) {
  await redis(['HSET', NET_WORTH_KEY, istToday(now), JSON.stringify(snapshot)]);
}
