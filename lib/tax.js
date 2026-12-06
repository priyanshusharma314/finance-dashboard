import { loadHoldings, valuePortfolio } from './portfolio.js';
import { amfiIndex, refreshPrices } from './prices.js';
import { assetClass, navHistory } from './scan.js';

// Tax view of your mutual funds: which units are long-term, the gains on them if sold today, gains
// already booked this financial year, how much of the yearly tax-free limit on long-term equity
// gains is used, and ELSS (tax-saving) investments and lock-ins. Figures only, not advice.
//
// Lots come from the CDSL email ledger, first in first out (how mutual fund units are taxed): each
// purchase is a lot dated on its NAV date, and a sale takes the oldest units first. A fund is left
// out when its emails don't add up to what you hold (units bought before your email history, or a
// purchase whose cost isn't known). The sale value of a redemption is estimated from the NAV of the
// day before its CDSL debit, the same rule that dates purchases.
//
// Rules used (FY 2025-26 onwards): equity-oriented funds are long-term after 12 months, taxed at
// 12.5% above ₹1.25 lakh of long-term gains a year, and 20% short-term. Other non-debt funds
// (international, gold and silver, most hybrids) are long-term after 24 months at 12.5%, short-term
// at your slab rate. Debt funds are taxed at your slab rate however long you hold them.

export const RULES = {
  exemptionPaise: 125_000_00,
  equity: { longAfterMonths: 12, longRate: 0.125, shortRate: 0.2 },
  other: { longAfterMonths: 24, longRate: 0.125, shortRate: null },
  debt: { longAfterMonths: null, longRate: null, shortRate: null },
  elssLockYears: 3
};
const SOON_DAYS = 90;
const DUST = 0.001;

const istDay = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
// Same day n years later (29 Feb becomes 1 Mar in other years).
const addYears = (ymd, n) => new Date(Date.UTC(Number(ymd.slice(0, 4)) + n, Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)))).toISOString().slice(0, 10);
const paise = (n) => Math.round(n);

// "Held for more than 12 months": long-term from the day after the anniversary.
export const longFrom = (ymd, months) => (months ? addDays(addYears(ymd, months / 12), 1) : null);

// Indian financial year (April to March) containing a date.
export function financialYear(ymd) {
  const year = Number(ymd.slice(0, 4));
  const start = ymd.slice(5) >= '04-01' ? year : year - 1;
  return { label: `${start}-${String(start + 1).slice(2)}`, start: `${start}-04-01`, end: `${start + 1}-03-31` };
}

// equity | other | debt, from the fund's SEBI category and name. `sure` is false where the
// treatment depends on how much of the fund is in Indian shares (balanced advantage, multi asset…).
export function taxClass(category = '', name = '') {
  const text = `${category} ${name}`;
  const asset = assetClass(category, name);
  if (asset === 'Equity') return { kind: 'equity', sure: !/fund of funds|\bfof\b/i.test(text) };
  if (asset === 'Hybrid') {
    if (/arbitrage|aggressive|equity savings/i.test(text)) return { kind: 'equity', sure: true };
    if (/conservative/i.test(text)) return { kind: 'debt', sure: true };
    return { kind: 'other', sure: false };
  }
  if (asset === 'Debt') return { kind: 'debt', sure: true };
  if (asset === 'International' || asset === 'Gold & silver') return { kind: 'other', sure: true };
  return { kind: 'other', sure: false };
}

export const isElss = (category = '', name = '') => /\belss\b|tax\s*saver|tax\s*saving|long term equity fund/i.test(`${category} ${name}`);

// First in, first out over one fund's ledger rows (oldest first). Lots left, and each sale with the
// lots it took units from. `complete` is false when a purchase cost is unknown or a sale took more
// units than the emails show were bought.
export function fifo(rows) {
  const lots = [];
  const sales = [];
  let complete = true;
  for (const row of rows) {
    if (row.kind === 'credit') {
      const known = row.costStatus === 'ok' && Number.isFinite(row.costPaise);
      if (!known) complete = false;
      lots.push({ date: row.navDate ?? istDay(Date.parse(row.at)), units: row.units, costPaise: known ? row.costPaise : null });
      continue;
    }
    let left = row.units;
    const pieces = [];
    while (left > DUST && lots.length) {
      const lot = lots[0];
      const take = Math.min(left, lot.units);
      const share = take / lot.units;
      pieces.push({ date: lot.date, units: take, costPaise: lot.costPaise === null ? null : lot.costPaise * share });
      if (lot.costPaise !== null) lot.costPaise *= 1 - share;
      lot.units -= take;
      left -= take;
      if (lot.units <= DUST) lots.shift();
    }
    if (left > DUST) complete = false;
    sales.push({ date: istDay(Date.parse(row.at)), units: row.units, pieces, unmatchedUnits: left > DUST ? left : 0 });
  }
  return { lots, sales, complete };
}

// The last NAV published before `ymd`: [date, nav] or null.
function navBeforeDay(rows, ymd) {
  let lo = 0;
  let hi = rows.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] < ymd) { found = rows[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

const emptyGains = () => ({ longPaise: 0, shortPaise: 0 });

// Everything for one fund. `nav` is today's NAV (null if unknown), `history` its NAV history rows.
export function fundTax({ isin, name, category, rows, units, nav, history, today, fy }) {
  const cls = taxClass(category, name);
  const months = RULES[cls.kind].longAfterMonths;
  const { lots, sales, complete } = fifo(rows);
  const lotUnits = lots.reduce((s, l) => s + l.units, 0);
  const held = units > DUST;
  const covered = held && complete && nav !== null && Math.abs(lotUnits - units) <= 0.01;

  const unrealised = emptyGains();
  const lotsOut = [];
  if (covered) {
    for (const lot of lots) {
      const valuePaise = lot.units * nav * 100;
      const gainPaise = valuePaise - lot.costPaise;
      const from = longFrom(lot.date, months);
      const isLong = from !== null && today >= from;
      unrealised[isLong ? 'longPaise' : 'shortPaise'] += gainPaise;
      lotsOut.push({ date: lot.date, units: lot.units, costPaise: lot.costPaise, valuePaise, gainPaise, longFrom: from, isLong });
    }
  }

  // Sales this financial year.
  const realised = { ...emptyGains(), valuePaise: 0, complete: true, sales: [] };
  for (const sale of sales.filter((s) => s.date >= fy.start && s.date <= fy.end)) {
    const at = history?.length ? navBeforeDay(history, sale.date) : null;
    if (!at || sale.unmatchedUnits || sale.pieces.some((p) => p.costPaise === null)) { realised.complete = false; continue; }
    const [saleDate, saleNav] = at;
    let longPaise = 0;
    let shortPaise = 0;
    for (const piece of sale.pieces) {
      const gain = piece.units * saleNav * 100 - piece.costPaise;
      const from = longFrom(piece.date, months);
      if (from !== null && saleDate >= from) longPaise += gain; else shortPaise += gain;
    }
    const valuePaise = sale.units * saleNav * 100;
    realised.longPaise += longPaise;
    realised.shortPaise += shortPaise;
    realised.valuePaise += valuePaise;
    realised.sales.push({ date: sale.date, navDate: saleDate, units: sale.units, valuePaise: paise(valuePaise), longPaise: paise(longPaise), shortPaise: paise(shortPaise) });
  }

  const elss = isElss(category, name);
  const fyCredits = rows.filter((r) => r.kind === 'credit' && (r.navDate ?? istDay(Date.parse(r.at))) >= fy.start && (r.navDate ?? istDay(Date.parse(r.at))) <= fy.end);
  const lockEnd = (date) => addYears(date, RULES.elssLockYears);
  const locked = elss && covered ? lotsOut.filter((l) => lockEnd(l.date) > today) : [];

  return {
    isin,
    name,
    category: category.replace(/^.*? - /, ''),
    taxClass: cls.kind,
    sure: cls.sure,
    held,
    covered,
    valuePaise: covered ? paise(lotsOut.reduce((s, l) => s + l.valuePaise, 0)) : null,
    costPaise: covered ? paise(lotsOut.reduce((s, l) => s + l.costPaise, 0)) : null,
    unrealised: { longPaise: paise(unrealised.longPaise), shortPaise: paise(unrealised.shortPaise) },
    longValuePaise: covered ? paise(lotsOut.filter((l) => l.isLong).reduce((s, l) => s + l.valuePaise, 0)) : null,
    soon: lotsOut.filter((l) => !l.isLong && l.longFrom && l.longFrom <= addDays(today, SOON_DAYS))
      .map((l) => ({ date: l.longFrom, units: l.units, gainPaise: paise(l.gainPaise), valuePaise: paise(l.valuePaise) })),
    nextLongFrom: lotsOut.filter((l) => !l.isLong && l.longFrom).map((l) => l.longFrom).sort()[0] ?? null,
    realised: { longPaise: paise(realised.longPaise), shortPaise: paise(realised.shortPaise), valuePaise: paise(realised.valuePaise), complete: realised.complete, sales: realised.sales },
    elss: elss ? {
      investedThisFyPaise: fyCredits.every((r) => r.costStatus === 'ok') ? fyCredits.reduce((s, r) => s + r.costPaise, 0) : null,
      lockedUnits: locked.reduce((s, l) => s + l.units, 0),
      lockedValuePaise: paise(locked.reduce((s, l) => s + l.valuePaise, 0)),
      nextUnlock: locked.length ? { date: lockEnd(locked[0].date), valuePaise: paise(locked.filter((l) => lockEnd(l.date) === lockEnd(locked[0].date)).reduce((s, l) => s + l.valuePaise, 0)) } : null,
      allUnlockedOn: locked.length ? lockEnd(locked.at(-1).date) : null
    } : null
  };
}

const sumOf = (list, pick) => paise(list.reduce((s, x) => s + (pick(x) ?? 0), 0));

export async function buildTax(now = Date.now()) {
  const loaded = await loadHoldings();
  const isins = [...loaded.demat.holdings, ...loaded.demat.needsFix, ...loaded.casHoldings].map((h) => h.isin).filter(Boolean);
  const prices = await refreshPrices({ isins });
  const portfolio = valuePortfolio(loaded, prices);
  const today = istDay(now);
  const fy = financialYear(today);

  const rowsOf = new Map();
  for (const row of [...loaded.ledger].filter((r) => r.isin?.startsWith('INF')).sort((a, b) => (a.at < b.at ? -1 : 1))) {
    rowsOf.set(row.isin, [...(rowsOf.get(row.isin) ?? []), row]);
  }
  const heldFunds = portfolio.holdings.filter((h) => h.kind === 'fund' && h.isin);
  const soldThisYear = [...rowsOf].filter(([isin, rows]) => !heldFunds.some((h) => h.isin === isin)
    && rows.some((r) => r.kind === 'debit' && istDay(Date.parse(r.at)) >= fy.start)).map(([isin]) => isin);
  if (!heldFunds.length && !soldThisYear.length) return { hasFunds: false };

  const { byIsin } = await amfiIndex();
  const targets = [
    ...heldFunds.map((h) => ({ isin: h.isin, name: h.name, units: h.units, nav: h.price ?? null })),
    ...soldThisYear.map((isin) => ({ isin, name: rowsOf.get(isin).at(-1).name ?? isin, units: 0, nav: null }))
  ];
  const histories = await Promise.all(targets.map((t) => {
    const code = byIsin.get(t.isin)?.code;
    return code ? navHistory(code, now).catch(() => null) : null;
  }));

  const funds = targets.map((t, i) => fundTax({
    ...t,
    name: t.name,
    category: histories[i]?.category ?? '',
    rows: rowsOf.get(t.isin) ?? [],
    history: histories[i]?.rows ?? null,
    today,
    fy
  }));

  const covered = funds.filter((f) => f.covered);
  const byClass = (kind) => covered.filter((f) => f.taxClass === kind);
  const realisedEquityLong = sumOf(funds.filter((f) => f.taxClass === 'equity'), (f) => f.realised.longPaise);
  const used = Math.min(RULES.exemptionPaise, Math.max(0, realisedEquityLong));
  const elssFunds = funds.filter((f) => f.elss);
  const heldValue = heldFunds.reduce((s, h) => s + (h.valuePaise ?? 0), 0);

  return {
    hasFunds: true,
    asOf: today,
    fy,
    rules: RULES,
    coverage: heldValue ? sumOf(covered, (f) => f.valuePaise) / heldValue : 0,
    missing: [
      ...funds.filter((f) => f.held && !f.covered).map((f) => f.name),
      ...portfolio.holdings.filter((h) => h.kind === 'fund' && !h.isin).map((h) => h.name)
    ],
    unrealised: Object.fromEntries(['equity', 'other', 'debt'].map((kind) => [kind, {
      longPaise: sumOf(byClass(kind), (f) => f.unrealised.longPaise),
      shortPaise: sumOf(byClass(kind), (f) => f.unrealised.shortPaise),
      valuePaise: sumOf(byClass(kind), (f) => f.valuePaise)
    }])),
    realised: {
      ...Object.fromEntries(['equity', 'other', 'debt'].map((kind) => [kind, {
        longPaise: sumOf(funds.filter((f) => f.taxClass === kind), (f) => f.realised.longPaise),
        shortPaise: sumOf(funds.filter((f) => f.taxClass === kind), (f) => f.realised.shortPaise)
      }])),
      sales: funds.flatMap((f) => f.realised.sales.map((s) => ({ ...s, name: f.name, taxClass: f.taxClass }))).sort((a, b) => (a.date < b.date ? 1 : -1)),
      incomplete: funds.filter((f) => !f.realised.complete).map((f) => f.name)
    },
    exemption: { limitPaise: RULES.exemptionPaise, usedPaise: used, leftPaise: RULES.exemptionPaise - used },
    soon: covered.flatMap((f) => f.soon.map((s) => ({ ...s, name: f.name, taxClass: f.taxClass })))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
    elss: elssFunds.length ? {
      investedThisFyPaise: elssFunds.some((f) => f.elss.investedThisFyPaise === null) ? null : sumOf(elssFunds, (f) => f.elss.investedThisFyPaise),
      lockedValuePaise: sumOf(elssFunds, (f) => f.elss.lockedValuePaise),
      nextUnlock: elssFunds.map((f) => f.elss.nextUnlock).filter(Boolean).sort((a, b) => (a.date < b.date ? -1 : 1))[0] ?? null,
      funds: elssFunds.map((f) => ({ name: f.name, covered: f.covered, ...f.elss }))
    } : null,
    funds: funds.filter((f) => f.held).map(({ soon, realised, elss, ...f }) => ({ ...f, realisedPaise: realised.longPaise + realised.shortPaise }))
      .sort((a, b) => (b.valuePaise ?? -1) - (a.valuePaise ?? -1))
  };
}
