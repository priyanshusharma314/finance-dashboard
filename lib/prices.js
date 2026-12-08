import zlib from 'node:zlib';
import { redis } from './redis.js';

// Free end-of-day prices, keyed by ISIN:
//   Mutual funds: AMFI's NAVAll.txt (every scheme's latest NAV, name and category, published nightly).
//   Stocks/ETFs/SGBs: the exchange "bhavcopy" (daily closing prices). BSE serves a plain CSV; NSE's
//   zipped copy (same UDiFF columns) is the fallback if BSE refuses a request.
//   Past NAVs (for the cost of a purchase): mfapi.in, a free mirror of AMFI's NAV history.
// Only prices for things you hold are stored, in one Redis key.

const PRICES_KEY = 'dhan:prices';
const FRESH_MS = 3 * 60 * 60 * 1000; // AMFI updates once a night, exchanges once a day.
const RETRY_AFTER_FAILURE_MS = 20 * 60 * 1000; // Don't hammer a source that just failed.
const AMFI_URL = 'https://portal.amfiindia.com/spages/NAVAll.txt';
const NAV_HISTORY_URL = (code) => `https://api.mfapi.in/mf/${code}`;
const HEADERS = { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' };
const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

export const ISIN = /^IN[A-Z0-9]{9}\d$/;
const istDate = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

function dmyToIso(text) {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(String(text).trim());
  return m && MONTHS[m[2].toLowerCase()] ? `${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1]}` : null;
}

async function get(url) {
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10_000), redirect: 'follow' });
  if (!response.ok) throw new Error(`${new URL(url).host} ${response.status}`);
  return response;
}

// --- Mutual fund NAVs -------------------------------------------------------------------------

export function fundCategory(amfiCategory = '', name = '') {
  if (/\b(gold|silver)\b/i.test(name)) return 'Gold & silver';
  if (/index fund/i.test(amfiCategory)) return 'Index funds';
  if (/equity|elss/i.test(amfiCategory)) return 'Equity funds';
  if (/hybrid|arbitrage/i.test(amfiCategory)) return 'Hybrid funds';
  if (/debt|liquid|gilt|money market|overnight|income/i.test(amfiCategory)) return 'Debt funds';
  return 'Other funds';
}

// Lines look like: code;ISIN growth/payout;ISIN reinvest;name;[plan;option;]NAV;dd-Mon-yyyy
// Section headers like "Open Ended Schemes(Equity Scheme - Mid Cap Fund)" give the category.
export function parseAmfiNavs(text) {
  const byIsin = new Map();
  const byCode = new Map();
  let category = '';
  for (const line of text.split(/\r?\n/)) {
    const header = /Schemes?\s*\((.+)\)\s*$/.exec(line.trim());
    if (header && !line.includes(';')) { category = header[1]; continue; }
    const parts = line.split(';').map((p) => p.trim());
    if (parts.length < 6 || !/^\d+$/.test(parts[0])) continue;
    const nav = Number(parts[parts.length - 2]);
    const date = dmyToIso(parts[parts.length - 1]);
    if (!(nav > 0) || !date) continue;
    // 8-column format splits plan/option out of the name; put them back for display.
    const name = parts.length >= 8 ? [parts[3], parts[4], parts[5]].filter((p) => p && p !== '-').join(' - ') : parts[3];
    // ETFs are listed with a NAV too, but you buy and sell them at the exchange price.
    const entry = { code: parts[0], nav, date, name, category: fundCategory(category, name), group: category, etf: /\bETFs?\b/i.test(category) };
    byCode.set(parts[0], entry);
    for (const isin of [parts[1], parts[2]]) if (ISIN.test(isin)) byIsin.set(isin, entry);
  }
  return { byIsin, byCode };
}

// One download per function invocation is plenty; NAVAll.txt is ~1.5 MB.
let amfiCache = null;
export function amfiIndex() {
  if (!amfiCache || Date.now() - amfiCache.at > 10 * 60 * 1000) {
    amfiCache = { at: Date.now(), promise: get(AMFI_URL).then((r) => r.text()).then(parseAmfiNavs) };
    amfiCache.promise.catch(() => { amfiCache = null; });
  }
  return amfiCache.promise;
}

// NAV that a purchase credited on `creditDate` (YYYY-MM-DD, IST) was allotted at: the last NAV
// published before that day. Checked against real Groww SIPs, where units are credited to the demat
// account the evening after the NAV date (debit on 1 Dec → allotted at the 1 Dec NAV → credited 2 Dec).
const historyCache = new Map();
export async function navBefore(isin, creditDate) {
  const fund = (await amfiIndex()).byIsin.get(isin);
  if (!fund || fund.etf) return null;
  if (!historyCache.has(fund.code)) {
    const promise = get(NAV_HISTORY_URL(fund.code)).then((r) => r.json()).then((body) => (body.data ?? [])
      .map((row) => ({ date: row.date.split('-').reverse().join('-'), nav: Number(row.nav) }))
      .filter((row) => row.nav > 0)
      .sort((a, b) => (a.date < b.date ? 1 : -1)));
    promise.catch(() => historyCache.delete(fund.code));
    historyCache.set(fund.code, promise);
  }
  return (await historyCache.get(fund.code)).find((row) => row.date < creditDate) ?? null;
}

// --- Exchange closing prices ------------------------------------------------------------------

function parseCsvLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(field); field = ''; } else field += ch;
  }
  out.push(field);
  return out;
}

// UDiFF bhavcopy (same columns from BSE and NSE). Returns Map ISIN -> quote.
export function parseBhavcopy(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const header = parseCsvLine(lines[0] ?? '').map((h) => h.trim());
  const col = (name) => header.indexOf(name);
  const idx = { date: col('TradDt'), type: col('FinInstrmTp'), isin: col('ISIN'), symbol: col('TckrSymb'), series: col('SctySrs'), name: col('FinInstrmNm'), close: col('ClsPric'), prev: col('PrvsClsgPric') };
  if (Object.values(idx).some((i) => i < 0)) throw new Error('Unexpected bhavcopy format');
  const quotes = new Map();
  for (const line of lines.slice(1)) {
    const row = parseCsvLine(line);
    const isin = row[idx.isin]?.trim();
    const close = Number(row[idx.close]);
    if (row[idx.type] !== 'STK' || !ISIN.test(isin ?? '') || !(close > 0)) continue;
    const quote = { close, prevClose: Number(row[idx.prev]) || null, date: row[idx.date], symbol: row[idx.symbol]?.trim(), name: row[idx.name]?.trim(), series: row[idx.series]?.trim() };
    // NSE lists some ISINs in several series; the normal-market "EQ" row is the one to use.
    if (!quotes.has(isin) || quote.series === 'EQ') quotes.set(isin, quote);
  }
  return quotes;
}

// NSE ships a single-file zip. Read the first entry's deflate stream directly.
export function unzipFirstEntry(buffer) {
  if (buffer.readUInt32LE(0) !== 0x04034b50) throw new Error('Not a zip file');
  const method = buffer.readUInt16LE(8);
  const start = 30 + buffer.readUInt16LE(26) + buffer.readUInt16LE(28);
  const size = buffer.readUInt32LE(18);
  const data = size ? buffer.subarray(start, start + size) : buffer.subarray(start);
  return method === 0 ? data.toString('utf8') : zlib.inflateRawSync(data).toString('utf8');
}

const bseUrl = (ymd) => `https://www.bseindia.com/download/BhavCopy/Equity/BhavCopy_BSE_CM_0_0_0_${ymd}_F_0000.CSV`;
const nseUrl = (ymd) => `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${ymd}_F_0000.csv.zip`;

// Latest available trading day's quotes: walks back over weekends, holidays and "not published yet".
// `prefer: 'nse'` asks NSE first: ETFs trade mostly there, so its closing price is the truer one.
export async function fetchLatestBhavcopy(now = Date.now(), { prefer = 'bse' } = {}) {
  const errors = [];
  const fromBse = async (ymd) => { const text = await (await get(bseUrl(ymd))).text(); return text.startsWith('TradDt') ? parseBhavcopy(text) : null; };
  const fromNse = async (ymd) => parseBhavcopy(unzipFirstEntry(Buffer.from(await (await get(nseUrl(ymd))).arrayBuffer())));
  const sources = prefer === 'nse' ? [fromNse, fromBse] : [fromBse, fromNse];
  for (let back = 0, tried = 0; back < 10 && tried < 5; back += 1) {
    const day = istDate(now - back * 864e5);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    tried += 1;
    const ymd = day.replaceAll('-', '');
    for (const source of sources) {
      try {
        const quotes = await source(ymd);
        if (quotes) return quotes;
      } catch (error) { errors.push(error.message); }
    }
  }
  throw new Error(`No exchange prices available (${errors.slice(-2).join('; ')})`);
}

export function findListing(quotes, query) {
  const q = String(query).trim().toUpperCase();
  if (ISIN.test(q)) return quotes.has(q) ? { isin: q, ...quotes.get(q) } : null;
  for (const [isin, quote] of quotes) if (quote.symbol?.toUpperCase() === q) return { isin, ...quote };
  return null;
}

// --- Stored price cache -----------------------------------------------------------------------

export async function loadPrices() {
  const raw = (await redis(['GET', PRICES_KEY])).result;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

const savePrices = (prices) => redis(['SET', PRICES_KEY, JSON.stringify(prices)]);

function due(check, now) {
  if (!check?.at) return true;
  return now - check.at > (check.ok ? FRESH_MS : RETRY_AFTER_FAILURE_MS);
}

// Keeps the previous NAV when a new one arrives, so the dashboard can show a day change for funds.
function mergeFundNav(previous, next) {
  const entry = { nav: next.nav, date: next.date, name: next.name, category: next.category };
  if (!previous || previous.date === next.date) return { ...entry, prevNav: previous?.prevNav ?? null, prevDate: previous?.prevDate ?? null, prevFor: previous?.prevFor ?? null };
  if (next.date < previous.date) return previous;
  return { ...entry, prevNav: previous.nav, prevDate: previous.date };
}

// Refreshes whatever is stale for the given ISINs. Mutual funds (INF…) are looked up in AMFI first;
// anything AMFI doesn't list (ETFs, shares, SGBs) is priced from the exchange. Never throws: on a
// source failure the last known prices stay and the failure is recorded for the UI.
export async function refreshPrices({ isins = [], force = false, now = Date.now() } = {}) {
  const prices = await loadPrices();
  prices.funds ??= {};
  prices.stocks ??= {};
  prices.checks ??= {};
  prices.exchangeOnly ??= {}; // INF ISINs AMFI doesn't list (ETFs trade on the exchange instead)
  prices.tried ??= {};
  let changed = false;

  const wanted = [...new Set(isins.filter((isin) => ISIN.test(isin)))];
  const untried = wanted.some((isin) => !prices.tried[isin]);
  const fundIsins = wanted.filter((isin) => isin.startsWith('INF') && !prices.exchangeOnly[isin]);

  if (fundIsins.length && (force || untried || due(prices.checks.funds, now))) {
    try {
      const { byIsin } = await amfiIndex();
      for (const isin of fundIsins) {
        const entry = byIsin.get(isin);
        if (entry && !entry.etf) prices.funds[isin] = mergeFundNav(prices.funds[isin], entry);
        else { prices.exchangeOnly[isin] = true; delete prices.funds[isin]; }
      }
      prices.checks.funds = { at: now, ok: true };
    } catch {
      prices.checks.funds = { at: now, ok: false };
    }
    changed = true;
  }

  // The day change needs the NAV just before the latest one. Comparing with the NAV stored at the last
  // refresh would span several days after a quiet spell (or nothing, the first time), so it is read
  // from the fund's NAV history once per new NAV date.
  const needPrev = fundIsins.filter((isin) => prices.funds[isin] && prices.funds[isin].prevFor !== prices.funds[isin].date);
  if (needPrev.length && (prices.checks.prev?.ok !== false || due(prices.checks.prev, now))) {
    let ok = true;
    await Promise.all(needPrev.map(async (isin) => {
      const fund = prices.funds[isin];
      try {
        const before = await navBefore(isin, fund.date);
        Object.assign(fund, before ? { prevNav: before.nav, prevDate: before.date, prevFor: fund.date } : { prevFor: fund.date });
      } catch { ok = false; }
    }));
    prices.checks.prev = { at: now, ok };
    changed = true;
  }

  const exchangeIsins = wanted.filter((isin) => !prices.funds[isin]);
  if (exchangeIsins.length && (force || exchangeIsins.some((isin) => !prices.tried[isin]) || due(prices.checks.stocks, now))) {
    try {
      const quotes = await fetchLatestBhavcopy(now);
      for (const isin of exchangeIsins) {
        const quote = quotes.get(isin);
        if (quote) prices.stocks[isin] = { close: quote.close, prevClose: quote.prevClose, date: quote.date, name: quote.name, symbol: quote.symbol };
      }
      prices.checks.stocks = { at: now, ok: true };
    } catch {
      prices.checks.stocks = { at: now, ok: false };
    }
    changed = true;
  }

  for (const isin of wanted) prices.tried[isin] = true;
  if (changed || untried) await savePrices(prices).catch(() => {});
  return prices;
}
