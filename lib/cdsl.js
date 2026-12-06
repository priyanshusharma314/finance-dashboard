import crypto from 'node:crypto';

// Parses CDSL's "Transactions In Your Demat Account" emails (from services@cdslindia.co.in).
// Each row: Sr. No. | Company Name | ISIN | Quantity | Debit / Credit | Date and Time (dd/mm/yyyy, IST).
// Cells are found by what they contain, not their position, so a reordered table still parses.
// Only the transaction rows are kept; the greeting and account number in the email are ignored.
// CDSL uses the same email for pledges ("Pledge" / "Unpledge" in the Debit / Credit column, e.g. a
// broker pledging fund units as margin). Pledged units stay in the account, so those rows are
// counted but not recorded. Anything else (e.g. a pledge invocation) is left unread to be noticed.

const ISIN = /^IN[A-Z0-9]{9}\d$/;
const KIND = /^(credit|debit)$/i;
const PLEDGE = /^(un)?pledged?$/i;
const WHEN = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const NUMBER = /^[\d,]+(?:\.\d+)?$/;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decode = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&([a-z]+|#39);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
const cellText = (html) => decode(html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function toIso([, dd, mm, yyyy, hh, min, ss = '00']) {
  const iso = `${yyyy}-${mm}-${dd}T${hh.padStart(2, '0')}:${min}:${ss}+05:30`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) || Number(mm) > 12 || Number(dd) > 31 ? null : date.toISOString();
}

// "SBI FUNDS MANAGEMENT LIMITED#SBI MF-SBI GOLD FUND DIRECT PL GROWTH" -> "SBI MF-SBI GOLD FUND DIRECT PL GROWTH"
const cleanName = (name) => (name.includes('#') ? name.split('#').slice(1).join('#') : name).trim();

const isPledgeRow = (cells) => cells.some((c) => ISIN.test(c)) && cells.some((c) => WHEN.test(c)) && cells.some((c) => PLEDGE.test(c));

function rowFromCells(cells) {
  const isinAt = cells.findIndex((c) => ISIN.test(c));
  const kindAt = cells.findIndex((c) => KIND.test(c));
  const whenAt = cells.findIndex((c) => WHEN.test(c));
  if (isinAt < 0 || kindAt < 0 || whenAt < 0) return null;
  // Quantity is the first plain number after the ISIN (the serial number comes before it).
  const quantityAt = cells.findIndex((c, i) => i > isinAt && NUMBER.test(c));
  if (quantityAt < 0) return null;
  const units = Number(cells[quantityAt].replace(/,/g, ''));
  const at = toIso(WHEN.exec(cells[whenAt]));
  if (!(units > 0) || !at) return null;
  const name = cells.filter((c, i) => i < isinAt && !/^\d+$/.test(c)).sort((a, b) => b.length - a.length)[0] ?? '';
  return { isin: cells[isinAt], name: cleanName(name), units, kind: cells[kindAt].toLowerCase(), at };
}

function readHtml(html) {
  const rows = [];
  let pledges = 0;
  for (const [, tr] of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    // Skip rows that wrap a nested table; their inner rows are matched on their own.
    if (/<table\b/i.test(tr)) continue;
    const cells = [...tr.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, c]) => cellText(c));
    const row = rowFromCells(cells);
    if (row) rows.push(row);
    else if (isPledgeRow(cells)) pledges += 1;
  }
  return { rows, pledges };
}

// Fallback for a plain-text body: rows flatten to "1 NAME ISIN QTY Credit dd/mm/yyyy hh:mm:ss".
function readText(text) {
  const flat = text.replace(/\s+/g, ' ');
  const pattern = /(\d+)\s+(.+?)\s+(IN[A-Z0-9]{9}\d)\s+([\d,]+(?:\.\d+)?)\s+(Credit|Debit)\s+(\d{2}\/\d{2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?)/gi;
  const rows = [];
  for (const m of flat.matchAll(pattern)) {
    const name = m[2].split(/Date and Time/i).pop().replace(/^\s*\d+\s+/, '');
    const at = toIso(WHEN.exec(m[6]));
    const units = Number(m[4].replace(/,/g, ''));
    if (at && units > 0) rows.push({ isin: m[3], name: cleanName(name), units, kind: m[5].toLowerCase(), at });
  }
  const pledges = [...flat.matchAll(/IN[A-Z0-9]{9}\d\s+[\d,]+(?:\.\d+)?\s+(?:Un)?pledged?\s+\d{2}\/\d{2}\/\d{4}/gi)].length;
  return { rows, pledges };
}

// -> { rows: [{ isin, name, units, kind: 'credit' | 'debit', at }], pledges: number of pledge rows }
export function readCdslEmail({ html = '', text = '' } = {}) {
  const fromHtml = html ? readHtml(String(html)) : { rows: [], pledges: 0 };
  return fromHtml.rows.length || fromHtml.pledges ? fromHtml : readText(String(text || cellText(String(html))));
}

export const parseCdslEmail = (email) => readCdslEmail(email).rows;

// Stable id: the same transaction (even from a re-sent or re-forwarded email) is stored once.
export const rowId = (row) => crypto.createHash('sha256').update(`${row.isin}|${row.units}|${row.kind}|${row.at}`).digest('hex').slice(0, 24);
