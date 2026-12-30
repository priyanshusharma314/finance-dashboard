import { loadHidden, watchList, withoutHidden } from './alerts.js';
import { loadEpf } from './epf.js';
import { loadWealthState, wealthOf } from './wealth.js';
import { upcomingOf } from './upcoming.js';
import { budgetsOf, loadBudgets } from './budgets.js';
import { manualList } from './manual.js';
import { loadNotes, withNotes } from './notes.js';
import { redis, loadTransactions } from './redis.js';
import { summarise, bankOf, categoriseRows, markBillPayments, parseCardLimits } from './summary.js';
import { aiEnabled, aiPause, categorizer, guessCategories, loadCategoryState } from './categories.js';

// Monthly bank statements (parsed by api/ingest/statement.py into the hash dhan:statements) checked
// against the SMS transactions.
//
// - Inside a statement's period the statement is the truth for that account: every statement row
//   counts once (as its matching SMS when there is one), SMS with no matching row are listed as
//   differences but not counted.
// - Outside any statement period, SMS count as before. Statement rows from before the first SMS
//   for an account are history, not differences.
// - Balances: the statement's closing balance is the account's balance at the end of its period;
//   SMS after that move it on (see summarise), so a newer SMS is never overridden by an older
//   statement.

export const STATEMENTS_KEY = 'dhan:statements';
const MATCH_DAYS = 2; // SMS time vs posting date: weekends and NEFT batches shift it by a day or two
const LIST_LIMIT = 100;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istDate = (iso) => new Date(new Date(iso).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const days = (a, b) => (Date.parse(a) - Date.parse(b)) / 864e5;
export const endOfDayIst = (date) => new Date(`${date}T23:59:59.999+05:30`).toISOString();
const middayIst = (date) => new Date(`${date}T12:00:00+05:30`).toISOString();

export async function loadStatements() {
  const flat = (await redis(['HGETALL', STATEMENTS_KEY])).result ?? [];
  const statements = [];
  for (let i = 1; i < flat.length; i += 2) {
    try { statements.push(JSON.parse(flat[i])); } catch { /* skip a damaged entry */ }
  }
  return statements;
}

export function reconcile(transactions, statements) {
  const valid = statements.filter((s) => s?.bank && s.accountHint && s.periodFrom && s.periodTo && Array.isArray(s.rows));
  const byBank = new Map();
  for (const s of valid) byBank.set(s.bank, (byBank.get(s.bank) ?? new Set()).add(s.accountHint));

  // Which statement account an SMS belongs to (SMS show the last 3 to 6 digits, or none).
  const accountOf = (tx) => {
    const set = byBank.get(bankOf(tx));
    if (!set) return null;
    const hint = tx.accountHint;
    if (!hint) return set.size === 1 ? [...set][0] : null;
    return [...set].find((last4) => last4.endsWith(hint) || hint.endsWith(last4)) ?? null;
  };

  const sms = transactions
    .filter((tx) => tx && Number.isFinite(tx.amountPaise) && tx.receivedAt)
    .map((tx) => ({ tx, account: accountOf(tx), date: istDate(tx.receivedAt) }));
  const smsStart = new Map();
  for (const s of sms) if (s.account && (!smsStart.has(s.account) || s.date < smsStart.get(s.account))) smsStart.set(s.account, s.date);

  const matched = new Map(); // sms tx id -> { statement, row }
  const ordered = [...valid].sort((a, b) => a.periodFrom.localeCompare(b.periodFrom));
  const covered = new Map(); // `${bank}:${last4}` -> latest periodTo processed, to skip overlapping rows
  const results = [];

  for (const statement of ordered) {
    const id = `${statement.bank}:${statement.accountHint}`;
    const coveredTo = covered.get(id) ?? '';
    const rows = statement.rows.filter((row) => row.date > coveredTo);
    if (statement.periodTo > coveredTo) covered.set(id, statement.periodTo);

    const pool = sms.filter((s) => bankOf(s.tx) === statement.bank && s.account === statement.accountHint && !matched.has(s.tx.id)
      && days(s.date, statement.periodFrom) >= -MATCH_DAYS && days(s.date, statement.periodTo) <= MATCH_DAYS);
    const start = smsStart.get(statement.accountHint) ?? null;
    const result = { statement, rows: [], start };

    for (const row of rows) {
      let best = null;
      for (const s of pool) {
        if (matched.has(s.tx.id) || s.tx.kind !== row.kind || s.tx.amountPaise !== row.amountPaise) continue;
        const gap = Math.abs(days(s.date, row.date));
        if (gap <= MATCH_DAYS && (!best || gap < best.gap || (gap === best.gap && s.tx.receivedAt < best.s.tx.receivedAt))) best = { s, gap };
      }
      if (best) matched.set(best.s.tx.id, { statement, row });
      result.rows.push({ row, sms: best?.s.tx ?? null, history: !start || row.date < start });
    }
    results.push(result);
  }

  // SMS inside a statement's period for its account, with no row: shown, not counted.
  const extraOf = new Map(); // statement -> [tx]
  const excluded = new Set();
  for (const s of sms) {
    if (!s.account || matched.has(s.tx.id)) continue;
    const statement = ordered.find((st) => st.bank === bankOf(s.tx) && st.accountHint === s.account && s.date >= st.periodFrom && s.date <= st.periodTo);
    if (!statement) continue;
    excluded.add(s.tx.id);
    extraOf.set(statement, [...(extraOf.get(statement) ?? []), s.tx]);
  }

  const effective = [];
  for (const s of sms) {
    if (excluded.has(s.tx.id)) continue;
    const match = matched.get(s.tx.id);
    // A late alert (e.g. received 1 Dec for a 30 Nov transaction) stays in the statement's month.
    const outside = match && (s.date < match.statement.periodFrom || s.date > match.statement.periodTo);
    effective.push({ ...s.tx, accountHint: s.account ?? s.tx.accountHint, ...(match ? { confirmed: true } : {}), ...(outside ? { receivedAt: middayIst(match.row.date) } : {}) });
  }
  for (const { statement, rows } of results) {
    rows.forEach(({ row, sms: match }, index) => {
      if (match) return;
      effective.push({
        id: `statement:${statement.bank}:${statement.accountHint}:${row.date}:${index}`,
        source: 'statement',
        bank: statement.bank,
        accountHint: statement.accountHint,
        kind: row.kind,
        amountPaise: row.amountPaise,
        balancePaise: null,
        merchant: row.name || `${statement.bank} transaction`,
        receivedAt: middayIst(row.date)
      });
    });
  }

  // The latest statement per account sets that account's balance at the end of its period.
  const anchors = new Map();
  for (const statement of ordered) {
    if (!Number.isFinite(statement.closingPaise)) continue;
    const id = `${statement.bank}:${statement.accountHint}`;
    const at = endOfDayIst(statement.periodTo);
    if (!anchors.has(id) || at > anchors.get(id).at) anchors.set(id, { balancePaise: statement.closingPaise, at, periodTo: statement.periodTo });
  }

  const checks = results.map(({ statement, rows, start }) => {
    const missing = rows.filter((r) => !r.sms && !r.history);
    const extra = extraOf.get(statement) ?? [];
    const balanceDiffs = rows.filter((r) => r.sms && Number.isFinite(r.sms.balancePaise) && Number.isFinite(r.row.balancePaise) && r.sms.balancePaise !== r.row.balancePaise);
    return {
      bank: statement.bank,
      accountHint: statement.accountHint,
      periodFrom: statement.periodFrom,
      periodTo: statement.periodTo,
      importedAt: statement.importedAt ?? null,
      openingPaise: statement.openingPaise ?? null,
      closingPaise: statement.closingPaise ?? null,
      transactions: rows.length,
      matched: rows.filter((r) => r.sms).length,
      history: rows.filter((r) => !r.sms && r.history).length,
      smsSince: start,
      differences: missing.length + extra.length + balanceDiffs.length,
      missing: missing.slice(0, LIST_LIMIT).map(({ row }) => ({ date: row.date, kind: row.kind, amountPaise: row.amountPaise, name: row.name ?? null })),
      extra: extra.slice(0, LIST_LIMIT).map((tx) => ({ receivedAt: tx.receivedAt, kind: tx.kind, amountPaise: tx.amountPaise, merchant: tx.merchant })),
      balanceDiffs: balanceDiffs.slice(0, LIST_LIMIT).map(({ row, sms: tx }) => ({ date: row.date, receivedAt: tx.receivedAt, name: row.name ?? tx.merchant, smsBalancePaise: tx.balancePaise, statementBalancePaise: row.balancePaise })),
      warnings: statement.warnings ?? []
    };
  }).sort((a, b) => b.periodTo.localeCompare(a.periodTo) || a.bank.localeCompare(b.bank));

  return { transactions: effective, anchors, checks };
}

// SMS + statements, reconciled, with the category state used to file each payment.
async function loadEffective() {
  const [transactions, statements, categoryState, notes, cardStatements] = await Promise.all([loadTransactions(), loadStatements(), loadCategoryState(), loadNotes().catch(() => new Map()), loadCardStatements()]);
  const reconciled = reconcile(transactions, statements);
  // A card bill paid through a payments app is told apart from spending by its amount.
  reconciled.transactions = markBillPayments(reconciled.transactions, cardStatements);
  // Your note and tags ride on each payment from here on.
  reconciled.transactions = withNotes(reconciled.transactions, notes);
  // Payments added by hand, each marked with whether it survived the statement check.
  const manual = manualList(transactions, new Set(reconciled.transactions.map((tx) => tx.id)));
  return { ...reconciled, manual, categoryState, cardStatements };
}

// The amounts due from credit card statement emails and Google Pay's card bill notices.
async function loadCardStatements() {
  const flat = (await redis(['HGETALL', 'dhan:card:statements'])).result ?? [];
  const list = [];
  for (let i = 1; i < flat.length; i += 2) { try { list.push(JSON.parse(flat[i])); } catch { /* skip a corrupt entry */ } }
  return list;
}

// Every payment, categorised, newest first (for questions about your money).
export async function loadCategorisedRows() {
  const { transactions, categoryState } = await loadEffective();
  return categoriseRows(transactions, categorizer(categoryState));
}

// Everything the dashboard and the daily email show: SMS + statements, reconciled, each payment categorised.
async function build(now) {
  const [{ transactions: effective, anchors, checks, manual, categoryState, cardStatements }, wealthState, budgetOverrides] = await Promise.all([loadEffective(), loadWealthState(), loadBudgets()]);
  const categorize = categorizer(categoryState);
  const summary = summarise(effective, now, { anchors, cardStatements, cardLimits: parseCardLimits(process.env.CARD_LIMITS), categorize, cash: wealthState.cash });
  // A problem finding subscriptions must never stop the dashboard loading.
  const rows = categoriseRows(effective, categorize);
  // The months that have any payment, newest first: the Transactions panel's month filter.
  const txMonths = [...new Set(rows.map((tx) => `${tx.ist.year}-${String(tx.ist.month + 1).padStart(2, '0')}`))].sort().reverse();
  // The tags in use, most used first: the Transactions panel's tag filter and the note box's suggestions.
  const tagCount = new Map();
  for (const tx of rows) for (const tag of tx.tags ?? []) tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1);
  const txTags = [...tagCount].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 60).map(([tag]) => tag);
  let watch = { subscriptions: [], alerts: [] };
  try { watch = watchList(rows, now); } catch (error) { console.error('Subscriptions and alerts failed:', error.message); }
  const wealth = wealthOf(wealthState, effective, now);
  let upcoming = { items: [], next30OutPaise: 0, beforeSalaryOutPaise: 0, salary: null };
  try { upcoming = upcomingOf(rows, { ...summary, ...wealth }, now); } catch (error) { console.error('Coming up failed:', error.message); }
  return { summary: { ...summary, manual, txMonths, txTags, cashKept: Boolean(wealthState.cash), statements: checks.slice(0, 24), watch, ...wealth, upcoming, budgets: budgetsOf(summary, budgetOverrides, now) }, categoryState };
}

export async function loadSummary(now = new Date()) {
  const [{ summary }, paused, hidden, epf] = await Promise.all([build(now), aiPause(), loadHidden(), loadEpf()]);
  const { pendingKeys, ...categories } = summary.categories;
  return { ...summary, categories: { ...categories, ai: aiEnabled(), aiPaused: paused }, watch: withoutHidden(summary.watch, hidden), epf };
}

// Ask the AI about merchants nothing recognised yet (one batch). { sorted, pending, paused }; sorted
// is null when the AI is off, paused or failed, and paused then says why.
export async function guessPendingCategories(now = new Date()) {
  const { summary, categoryState } = await build(now);
  const keys = summary.categories.pendingKeys;
  const sorted = await guessCategories(keys, categoryState);
  return { sorted, pending: Math.max(0, keys.length - (sorted ?? 0)), paused: sorted ? null : await aiPause() };
}
