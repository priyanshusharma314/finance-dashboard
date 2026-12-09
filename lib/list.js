import { CATEGORY_IDS } from './categories.js';
import { pickRow } from './summary.js';
import { loadCategorisedRows } from './statements.js';

// The full transaction list behind the dashboard's Transactions panel: every payment Kosh counts
// (SMS, card alerts, statement rows, ones added by hand), newest first, narrowed by the panel's search
// box and filters and handed over a page at a time. The totals cover everything that matched, not
// just the page.

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const PAGE = 50;
const MAX_PAGE = 200;
const monthOf = (row) => `${row.ist.year}-${String(row.ist.month + 1).padStart(2, '0')}`;
const hintsAgree = (a, b) => !a || !b || String(a).endsWith(String(b)) || String(b).endsWith(String(a));

// "blinkit 595" → every word must be in the name (or the bank), or be the amount in rupees.
function matcher(text) {
  const words = String(text ?? '').toLowerCase().replace(/[₹,]/g, '').split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return null;
  return (row) => {
    const hay = `${row.merchant ?? ''} ${row.bank ?? ''} ${row.accountHint ?? ''}`.toLowerCase();
    return words.every((word) => hay.includes(word) || (/^\d+(?:\.\d{1,2})?$/.test(word) && (row.amountPaise === Math.round(Number(word) * 100) || Math.round(row.amountPaise / 100) === Number(word))));
  };
}

// filter: { q, month: "YYYY-MM", category: an id | "cardbill", kind: "debit" | "credit",
//           account: { bank, accountHint, card }, offset, limit }; anything missing or odd is ignored.
export function filterRows(rows, filter = {}) {
  const month = MONTH.test(String(filter.month ?? '')) ? filter.month : null;
  const category = CATEGORY_IDS.has(filter.category) || filter.category === 'cardbill' ? filter.category : null;
  const kind = filter.kind === 'debit' || filter.kind === 'credit' ? filter.kind : null;
  const account = filter.account && typeof filter.account === 'object' && typeof filter.account.bank === 'string' ? filter.account : null;
  const matches = matcher(String(filter.q ?? '').slice(0, 80));
  return rows.filter((row) => (!month || monthOf(row) === month)
    && (!category || row.category === category)
    && (!kind || row.kind === kind)
    && (!account || (row.bank === account.bank && Boolean(row.card) === Boolean(account.card) && hintsAgree(row.accountHint, account.accountHint)))
    && (!matches || matches(row)));
}

export async function listTransactions(filter = {}, { loadRows = loadCategorisedRows } = {}) {
  const found = filterRows(await loadRows(), filter);
  const offset = Math.max(0, Math.floor(Number(filter.offset) || 0));
  const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(filter.limit) || PAGE)));
  const sum = (list) => list.reduce((total, row) => total + row.amountPaise, 0);
  return {
    rows: found.slice(offset, offset + limit).map(pickRow),
    total: found.length,
    offset,
    more: offset + limit < found.length,
    outPaise: sum(found.filter((row) => row.kind === 'debit')),
    spendingPaise: sum(found.filter((row) => row.spending)),
    inPaise: sum(found.filter((row) => row.kind === 'credit'))
  };
}
