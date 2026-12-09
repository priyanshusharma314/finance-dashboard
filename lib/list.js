import { CATEGORIES, CATEGORY_IDS } from './categories.js';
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

// "blinkit 595" → every word must be in the name, the bank, your note or a tag, or be the amount in rupees.
function matcher(text) {
  const words = String(text ?? '').toLowerCase().replace(/[₹,]/g, '').split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return null;
  return (row) => {
    const hay = `${row.merchant ?? ''} ${row.bank ?? ''} ${row.accountHint ?? ''} ${row.note ?? ''} ${(row.tags ?? []).join(' ')}`.toLowerCase();
    return words.every((word) => hay.includes(word) || (/^\d+(?:\.\d{1,2})?$/.test(word) && (row.amountPaise === Math.round(Number(word) * 100) || Math.round(row.amountPaise / 100) === Number(word))));
  };
}

// filter: { q, month: "YYYY-MM", category: an id | "cardbill", kind: "debit" | "credit",
//           account: { bank, accountHint, card }, tag, offset, limit }; anything missing or odd is ignored.
export function filterRows(rows, filter = {}) {
  const month = MONTH.test(String(filter.month ?? '')) ? filter.month : null;
  const category = CATEGORY_IDS.has(filter.category) || filter.category === 'cardbill' ? filter.category : null;
  const kind = filter.kind === 'debit' || filter.kind === 'credit' ? filter.kind : null;
  const account = filter.account && typeof filter.account === 'object' && typeof filter.account.bank === 'string' ? filter.account : null;
  const matches = matcher(String(filter.q ?? '').slice(0, 80));
  const tag = typeof filter.tag === 'string' && filter.tag ? filter.tag.toLowerCase().slice(0, 24) : null;
  return rows.filter((row) => (!month || monthOf(row) === month)
    && (!category || row.category === category)
    && (!kind || row.kind === kind)
    && (!account || (row.bank === account.bank && Boolean(row.card) === Boolean(account.card) && hintsAgree(row.accountHint, account.accountHint)))
    && (!tag || (row.tags ?? []).includes(tag))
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

// --- Export ------------------------------------------------------------------------------------
// Everything the filters match as a CSV file for a spreadsheet. Names and notes come from outside
// (SMS text, what you typed), so a cell that would start a formula is made plain text.
const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const MAX_EXPORT = 5000;
const cell = (value) => {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const rupees = (paise) => (paise / 100).toFixed(2);
const two = (n) => String(n).padStart(2, '0');
const istTime = (iso) => new Date(Date.parse(iso) + 5.5 * 3600 * 1000).toISOString().slice(11, 16);

export async function exportCsv(filter = {}, { loadRows = loadCategorisedRows, now = new Date() } = {}) {
  const found = filterRows(await loadRows(), filter).slice(0, MAX_EXPORT);
  const header = ['Date', 'Time', 'Name', 'Money out', 'Money in', 'Category', 'Counts as spending', 'Account', 'From', 'Note', 'Tags'];
  const lines = found.map((row) => [
    `${row.ist.year}-${two(row.ist.month + 1)}-${two(row.ist.day)}`,
    // Statement rows and earlier days added by hand have no real time.
    row.source === 'statement' ? '' : istTime(row.receivedAt),
    row.merchant,
    row.kind === 'debit' ? rupees(row.amountPaise) : '',
    row.kind === 'credit' ? rupees(row.amountPaise) : '',
    row.kind !== 'debit' ? '' : row.category === 'cardbill' ? 'Card bill payment' : LABEL.get(row.category) ?? 'Other',
    row.kind !== 'debit' ? '' : row.spending ? 'yes' : 'no',
    `${row.bank ?? ''}${row.accountHint ? ` ${row.accountHint}` : ''}${row.card ? ' (card)' : ''}`,
    row.source === 'manual' ? 'Added by you' : row.source === 'statement' ? 'Bank statement' : row.card ? 'Card alert' : 'SMS',
    row.note ?? '',
    (row.tags ?? []).join(' ')
  ].map(cell).join(','));
  const stamp = new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  // The leading mark makes Excel read ₹ and other non-English letters correctly.
  return { csv: `\ufeff${[header.join(','), ...lines].join('\r\n')}\r\n`, filename: `kosh-transactions-${stamp}.csv`, count: found.length };
}
