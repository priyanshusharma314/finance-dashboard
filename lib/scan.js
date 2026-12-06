import { loadHoldings, valuePortfolio } from './portfolio.js';
import { amfiIndex, refreshPrices } from './prices.js';
import { redis } from './redis.js';
import { xirr } from './xirr.js';

// Mutual fund scan: how your funds grew against what you put in, how the same purchases would have
// done in an index, each fund's return against its benchmark, and where the money sits by asset
// class and market cap. Everything comes from public NAV histories (mfapi.in) and your own holdings.
//
// Benchmarks are index funds (direct plans), so their returns include a small fund cost; that is
// what you could actually have bought instead. Allocations go by each fund's SEBI category, not by
// its underlying stocks: no free source publishes fund holdings.

export const BENCHMARKS = [
  { id: 'n50', label: 'Nifty 50', code: '120716' },
  { id: 'n100', label: 'Nifty 100', code: '147666' },
  { id: 'n500', label: 'Nifty 500', code: '147625' },
  { id: 'mid150', label: 'Nifty Midcap 150', code: '147622' },
  { id: 'small250', label: 'Nifty Smallcap 250', code: '147623' },
  { id: 'nasdaq100', label: 'Nasdaq 100', code: '149219' }
];
const PERIODS = [1, 3, 5];
const IN_LINE = 0.01; // within ±1 percentage point a year counts as in line
const HISTORY_FRESH_MS = 12 * 3600 * 1000;
const SCAN_FRESH_MS = 6 * 3600 * 1000;
const KEEP_YEARS = 6;
const SCAN_KEY = 'dhan:scan';
const historyKey = (code) => `dhan:navhist:${code}`;

const istDay = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const addYears = (ymd, n) => `${Number(ymd.slice(0, 4)) + n}${ymd.slice(4)}`;

// --- NAV histories (cached in Redis, refreshed twice a day) -----------------------------------

async function fetchHistory(code, now) {
  const response = await fetch(`https://api.mfapi.in/mf/${code}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`mfapi ${response.status}`);
  const body = await response.json();
  const cutoff = addYears(istDay(now), -KEEP_YEARS);
  const rows = (body.data ?? [])
    .map((r) => [String(r.date).split('-').reverse().join('-'), Number(r.nav)])
    .filter(([date, nav]) => nav > 0 && date >= cutoff)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { at: now, name: body.meta?.scheme_name ?? '', category: body.meta?.scheme_category ?? '', rows };
}

export async function navHistory(code, now) {
  let cached = null;
  try { cached = JSON.parse((await redis(['GET', historyKey(code)])).result ?? 'null'); } catch { /* refetch */ }
  if (cached && now - cached.at < HISTORY_FRESH_MS) return cached;
  try {
    const fresh = await fetchHistory(code, now);
    if (fresh.rows.length) await redis(['SET', historyKey(code), JSON.stringify(fresh), 'EX', String(7 * 86400)]);
    return fresh.rows.length ? fresh : cached;
  } catch {
    return cached; // mfapi down: an older history is better than none
  }
}

// NAV on a date: the last one published on or before it.
export function navAt(rows, ymd) {
  let lo = 0;
  let hi = rows.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] <= ymd) { found = rows[mid][1]; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

function cagr(rows, end, years) {
  if (!rows?.length) return null;
  const start = addYears(end, -years);
  if (rows[0][0] > addDays(start, 7)) return null; // not old enough
  const a = navAt(rows, start);
  const b = navAt(rows, end);
  return a && b ? (b / a) ** (1 / years) - 1 : null;
}

// --- Classifying funds by SEBI category and name ------------------------------------------------

export function assetClass(category = '', name = '') {
  const text = `${category} ${name}`;
  if (/\b(gold|silver)\b/i.test(name)) return 'Gold & silver';
  if (/overseas|international|global|nasdaq|s&p 500|\bus\b|world/i.test(text)) return 'International';
  if (/debt|liquid|gilt|money market|overnight|income|bond|credit risk|duration|banking and psu|floater|\bsdl\b|g-?sec|target maturity/i.test(text)) return 'Debt';
  if (/hybrid|arbitrage|balanced|asset allocation|equity savings/i.test(text)) return 'Hybrid';
  if (/equity|elss|index|etf|nifty|sensex/i.test(text)) return 'Equity';
  return 'Other';
}

export function capBucket(category = '', name = '') {
  if (assetClass(category, name) !== 'Equity') return 'Other assets';
  if (/large\s*&\s*mid/i.test(category)) return 'Flexi & multi cap';
  if (/small\s*cap/i.test(category) || /small\s*cap|smallcap/i.test(name)) return 'Small';
  if (/mid\s*cap/i.test(category) || /mid\s*cap|midcap/i.test(name)) return 'Mid';
  if (/large\s*cap/i.test(category) || /nifty\s*50\b|nifty50|nifty\s*100\b|next\s*50|sensex/i.test(name)) return 'Large';
  return 'Flexi & multi cap';
}

export function benchmarkFor(category = '', name = '') {
  const asset = assetClass(category, name);
  if (asset === 'International') return /nasdaq/i.test(name) ? 'nasdaq100' : null;
  if (asset !== 'Equity') return null;
  const cap = capBucket(category, name);
  if (cap === 'Small') return 'small250';
  if (cap === 'Mid') return 'mid150';
  if (cap === 'Large') return /nifty\s*50\b|nifty50|sensex/i.test(name) && !/large\s*cap/i.test(category) ? 'n50' : 'n100';
  return 'n500';
}

// --- Purchases over time, from the CDSL ledger --------------------------------------------------

// Dated events for one fund, or null when its history isn't complete (a purchase without a known
// cost, or units that don't add up to what you hold now).
function eventsFor(isin, ledger, unitsNow) {
  const rows = ledger.filter((r) => r.isin === isin).sort((a, b) => (a.at < b.at ? -1 : 1));
  if (!rows.length) return null;
  let units = 0;
  const events = [];
  for (const row of rows) {
    if (row.kind === 'credit') {
      if (row.costStatus !== 'ok') return null;
      units += row.units;
      events.push({ date: row.navDate ?? istDay(Date.parse(row.at)), units: row.units, paise: row.costPaise });
    } else {
      const keep = units > 0 ? Math.max(0, 1 - row.units / units) : 0;
      units -= row.units;
      events.push({ date: istDay(Date.parse(row.at)), keep });
    }
  }
  return Math.abs(units - unitsNow) <= 0.01 ? events.sort((a, b) => (a.date < b.date ? -1 : 1)) : null;
}

// Sample dates: daily for the last 120 days, weekly before that, ending on `end`.
function sampleDates(start, end) {
  const dates = [];
  const daily = addDays(end, -120);
  for (let d = start; d <= end; d = addDays(d, d < daily ? 7 : 1)) dates.push(d);
  if (dates.at(-1) !== end) dates.push(end);
  return dates;
}

function growthSeries(tracked, benchHistories, end) {
  if (!tracked.length) return null;
  const start = tracked.reduce((min, f) => (f.events[0].date < min ? f.events[0].date : min), end);
  const dates = sampleDates(start, end);
  // Running state per fund: units held, money in, and the units the same money would have bought
  // in each benchmark.
  const state = tracked.map((f) => ({ f, i: 0, units: 0, invested: 0, bench: Object.fromEntries(BENCHMARKS.map((b) => [b.id, 0])) }));
  const usable = new Set(BENCHMARKS.filter((b) => benchHistories[b.id]?.rows.length && benchHistories[b.id].rows[0][0] <= start).map((b) => b.id));
  const points = [];
  for (const d of dates) {
    let value = 0;
    let invested = 0;
    const bench = Object.fromEntries([...usable].map((id) => [id, 0]));
    for (const s of state) {
      while (s.i < s.f.events.length && s.f.events[s.i].date <= d) {
        const e = s.f.events[s.i++];
        if (e.paise !== undefined) {
          s.units += e.units;
          s.invested += e.paise;
          for (const id of usable) s.bench[id] += e.paise / (navAt(benchHistories[id].rows, e.date) ?? Infinity);
        } else {
          s.units *= e.keep; // keep = 1 − units sold / units held
          s.invested *= e.keep;
          for (const id of usable) s.bench[id] *= e.keep;
        }
      }
      value += s.units * (navAt(s.f.rows, d) ?? 0) * 100; // paise
      invested += s.invested;
      for (const id of usable) bench[id] += s.bench[id] * (navAt(benchHistories[id].rows, d) ?? 0);
    }
    points.push({ d, v: Math.round(value), i: Math.round(invested), b: Object.fromEntries(Object.entries(bench).map(([k, x]) => [k, Math.round(x)])) });
  }
  const last = points.at(-1);
  // Annualised returns from the dated purchases (only when nothing was sold: sale proceeds aren't known).
  const sold = tracked.some((f) => f.events.some((e) => e.paise === undefined));
  const flows = sold ? null : tracked.flatMap((f) => f.events.map((e) => ({ date: e.date, amount: -e.paise })));
  const rate = (terminal) => (flows ? xirr([...flows, { date: end, amount: terminal }]) : null);
  return {
    points: points.map((p) => ({ ...p, v: p.v / 100, i: p.i / 100, b: Object.fromEntries(Object.entries(p.b).map(([k, x]) => [k, x / 100])) })),
    xirr: rate(last.v),
    benchmarks: BENCHMARKS.filter((b) => usable.has(b.id)).map((b) => ({ id: b.id, label: b.label, valuePaise: last.b[b.id], xirr: rate(last.b[b.id]) })),
    unavailable: BENCHMARKS.filter((b) => !usable.has(b.id)).map((b) => b.label)
  };
}

// --- The scan -----------------------------------------------------------------------------------

export async function buildScan(now = Date.now()) {
  const loaded = await loadHoldings();
  const isins = [...loaded.demat.holdings, ...loaded.demat.needsFix, ...loaded.casHoldings].map((h) => h.isin).filter(Boolean);
  const prices = await refreshPrices({ isins });
  const portfolio = valuePortfolio(loaded, prices);
  const funds = portfolio.holdings.filter((h) => h.kind === 'fund' && h.valuePaise != null && h.isin);
  if (!funds.length) return { hasFunds: false };

  const signature = JSON.stringify([funds.map((f) => [f.isin, f.units, f.priceDate]), loaded.ledger.length]);
  try {
    const cached = JSON.parse((await redis(['GET', SCAN_KEY])).result ?? 'null');
    if (cached?.signature === signature && now - cached.at < SCAN_FRESH_MS) return cached.scan;
  } catch { /* rebuild */ }

  const { byIsin } = await amfiIndex();
  const codeOf = (isin) => byIsin.get(isin)?.code ?? null;
  const [fundHistories, benchList] = await Promise.all([
    Promise.all(funds.map((f) => (codeOf(f.isin) ? navHistory(codeOf(f.isin), now) : null))),
    Promise.all(BENCHMARKS.map((b) => navHistory(b.code, now)))
  ]);
  const benchHistories = Object.fromEntries(BENCHMARKS.map((b, i) => [b.id, benchList[i]]));
  const benchLabel = Object.fromEntries(BENCHMARKS.map((b) => [b.id, b.label]));

  const total = funds.reduce((sum, f) => sum + f.valuePaise, 0);
  const rows = funds.map((f, i) => {
    const history = fundHistories[i];
    const category = history?.category ?? '';
    const bench = benchmarkFor(category, f.name);
    const end = history?.rows.at(-1)?.[0] ?? null;
    const benchRows = bench ? benchHistories[bench]?.rows : null;
    const periods = {};
    for (const years of PERIODS) {
      const fundRate = end ? cagr(history.rows, end, years) : null;
      const benchEnd = benchRows?.length ? (benchRows.at(-1)[0] < end ? benchRows.at(-1)[0] : end) : null;
      const benchRate = benchEnd ? cagr(benchRows, benchEnd, years) : null;
      const diff = fundRate !== null && benchRate !== null ? fundRate - benchRate : null;
      periods[years] = { fund: fundRate, bench: benchRate, diff, status: diff === null ? null : diff > IN_LINE ? 'out' : diff < -IN_LINE ? 'under' : 'inline' };
    }
    return {
      isin: f.isin,
      name: f.name,
      category: category.replace(/^.*? - /, '') || f.category,
      asset: assetClass(category, f.name),
      cap: capBucket(category, f.name),
      benchmark: bench ? benchLabel[bench] : null,
      valuePaise: f.valuePaise,
      investedPaise: f.investedPaise,
      weight: f.valuePaise / total,
      periods,
      history,
      events: eventsFor(f.isin, loaded.ledger, f.units)
    };
  });

  const split = (field, order) => order
    .map((label) => ({ label, valuePaise: rows.filter((r) => r[field] === label).reduce((s, r) => s + r.valuePaise, 0) }))
    .filter((x) => x.valuePaise > 0)
    .map((x) => ({ ...x, pct: x.valuePaise / total }));

  const tracked = rows.filter((r) => r.events && r.history?.rows.length).map((r) => ({ events: r.events, rows: r.history.rows }));
  const latest = rows.map((r) => r.history?.rows.at(-1)?.[0]).filter(Boolean).sort().at(-1) ?? istDay(now);
  const trackedValue = rows.filter((r) => r.events && r.history?.rows.length).reduce((s, r) => s + r.valuePaise, 0);
  const withCost = funds.filter((f) => f.investedPaise != null);
  const invested = withCost.reduce((s, f) => s + f.investedPaise, 0);
  const costValue = withCost.reduce((s, f) => s + f.valuePaise, 0);

  const scan = {
    hasFunds: true,
    asOf: latest,
    totals: { valuePaise: total, investedPaise: invested, gainPaise: costValue - invested, gainPct: invested ? (costValue - invested) / invested : null, costCoverage: costValue / total },
    growth: growthSeries(tracked, benchHistories, latest),
    growthCoverage: trackedValue / total,
    growthMissing: rows.filter((r) => !r.events).map((r) => r.name),
    funds: rows.map(({ history, events, ...r }) => r).sort((a, b) => b.valuePaise - a.valuePaise),
    asset: split('asset', ['Equity', 'International', 'Hybrid', 'Debt', 'Gold & silver', 'Other']),
    cap: split('cap', ['Large', 'Mid', 'Small', 'Flexi & multi cap', 'Other assets']),
    benchmarks: BENCHMARKS.map(({ id, label }) => ({ id, label }))
  };
  await redis(['SET', SCAN_KEY, JSON.stringify({ signature, at: now, scan }), 'EX', String(86400)]).catch(() => {});
  return scan;
}
