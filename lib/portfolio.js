import { redis } from './redis.js';
import { casCheck, fillMissingCosts, holdingsFromLedger, loadCas, loadLedger, loadOverrides, syncStatus } from './demat.js';
import { refreshPrices } from './prices.js';
import { xirr } from './xirr.js';

// Holdings come from two places:
//   1. Your demat accounts (CDSL emails + the monthly CDSL CAS → lib/demat.js). Mutual funds bought
//      on Groww live here, as do shares and ETFs. Updated automatically.
//   2. An uploaded CAMS/KFintech CAS (api/cas.py → dhan:portfolio:mf), for funds held outside demat.
//      A fund present in both is taken from the demat ledger.
// Values are recomputed from the latest stored prices on every read.

export const FUNDS_KEY = 'dhan:portfolio:mf';
const CAS_CATEGORY = { EQUITY: 'Equity funds', DEBT: 'Debt funds', OTHER: 'Other funds' };
const paise = (rupees) => Math.round(rupees * 100);
const today = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

// Purchases (money in) plus what the holding is worth on its price date (money out), for XIRR.
const cashFlows = (h) => [...h.flows.map((f) => ({ date: f.date, amount: -f.paise })), { date: h.priceDate ?? today(), amount: h.valuePaise }];

async function loadCasFunds() {
  const raw = (await redis(['GET', FUNDS_KEY])).result;
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

export const clearFunds = () => redis(['DEL', FUNDS_KEY]);

export async function loadHoldings() {
  const [ledger, overrides, cas, dematCas] = await Promise.all([loadLedger(), loadOverrides(), loadCasFunds(), loadCas()]);
  const demat = holdingsFromLedger(ledger, overrides, dematCas);
  const inDemat = new Set([...demat.holdings, ...demat.needsFix].map((h) => h.isin));
  const casHoldings = (cas?.holdings ?? []).filter((f) => !f.isin || !inDemat.has(f.isin));
  return { ledger, demat, cas, casHoldings, dematCas };
}

function kindOf(isin, prices) {
  if (prices.funds?.[isin]) return 'fund';
  if (isin?.startsWith('INE')) return 'stock';
  if (isin?.startsWith('INF')) return prices.exchangeOnly?.[isin] ? 'etf' : 'fund';
  return 'bond';
}

const shiftDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const tidy = (name) => String(name ?? '').replace(/\s+/g, ' ').trim();

function valueHolding(h, prices) {
  const fundPrice = prices.funds?.[h.isin];
  const quote = prices.stocks?.[h.isin];
  const kind = h.source === 'cas' ? 'fund' : kindOf(h.isin, prices);

  let price = null;
  let priceDate = null;
  let prev = null;
  if (fundPrice) ({ nav: price, date: priceDate, prevNav: prev } = fundPrice);
  else if (quote) ({ close: price, date: priceDate, prevClose: prev } = quote);
  else if (h.source === 'cas') { price = h.statementNav; priceDate = h.statementDate; }

  const name = tidy(fundPrice?.name || quote?.name || h.name);
  const category = fundPrice?.category
    ?? (h.source === 'cas' ? CAS_CATEGORY[h.type] ?? 'Other funds' : null)
    ?? (/\b(gold|silver)\b/i.test(name) ? 'Gold & silver' : { stock: 'Stocks', etf: 'ETFs', bond: 'Bonds & SGBs', fund: 'Other funds' }[kind]);

  const valuePaise = price === null ? (h.source === 'cas' ? h.statementValuePaise : null) : paise(h.units * price);
  const investedPaise = h.costPaise ?? null;
  return {
    kind,
    source: h.source,
    id: h.isin || String(h.amfi || h.name),
    isin: h.isin ?? null,
    name,
    detail: quote?.symbol ?? (h.source === 'cas' ? 'CAS' : kind === 'fund' ? 'Fund' : ''),
    category,
    units: h.units,
    price,
    priceDate,
    live: Boolean(fundPrice || quote),
    valuePaise,
    investedPaise,
    gainPaise: investedPaise == null || valuePaise == null ? null : valuePaise - investedPaise,
    dayChangePaise: price !== null && prev ? paise(h.units * (price - prev)) : null,
    dayChangePct: price !== null && prev ? price / prev - 1 : null,
    flows: investedPaise != null && valuePaise != null && h.flows?.length ? h.flows : null,
    edited: Boolean(h.edited),
    fromCas: h.anchor === 'cas',
    accounts: h.accounts ?? null
  };
}

export function valuePortfolio({ demat, casHoldings = [], cas = null, sync = null, ledger = [], dematCas = null }, prices = {}) {
  const holdings = [
    ...demat.holdings.map((h) => valueHolding({ ...h, source: 'demat' }, prices)),
    ...casHoldings.map((h) => valueHolding({ ...h, source: 'cas' }, prices))
  ].sort((a, b) => (b.valuePaise ?? -1) - (a.valuePaise ?? -1));
  // XIRR per holding, then for everything whose purchase dates are known. The dated purchases stay
  // on the server; only the rates are sent.
  const dated = holdings.filter((h) => h.flows);
  for (const h of holdings) {
    h.xirr = h.flows ? xirr(cashFlows(h)) : null;
    h.xirrNew = Boolean(h.flows) && h.xirr === null && h.flows.every((f) => f.date > shiftDays(h.priceDate ?? today(), -30));
  }
  const portfolioXirr = dated.length ? xirr(dated.flatMap(cashFlows)) : null;
  const datedValue = dated.reduce((total, h) => total + h.valuePaise, 0);
  for (const h of holdings) delete h.flows;

  const sum = (list, field) => list.reduce((total, h) => total + h[field], 0);
  const valued = holdings.filter((h) => h.valuePaise != null);
  const withCost = valued.filter((h) => h.gainPaise != null);
  const withDay = valued.filter((h) => h.dayChangePaise != null);
  const investedWithCost = sum(withCost, 'investedPaise');

  const categories = new Map();
  for (const h of valued) categories.set(h.category, (categories.get(h.category) ?? 0) + h.valuePaise);

  return {
    hasHoldings: holdings.length > 0,
    totals: {
      valuePaise: sum(valued, 'valuePaise'),
      investedPaise: investedWithCost,
      gainPaise: sum(withCost, 'gainPaise'),
      gainPct: investedWithCost ? sum(withCost, 'gainPaise') / investedWithCost : null,
      costCoverage: valued.length ? withCost.length / valued.length : 0,
      dayChangePaise: withDay.length ? sum(withDay, 'dayChangePaise') : null,
      dayChangePct: withDay.length && sum(withDay, 'valuePaise') !== sum(withDay, 'dayChangePaise')
        ? sum(withDay, 'dayChangePaise') / (sum(withDay, 'valuePaise') - sum(withDay, 'dayChangePaise')) : null,
      xirr: portfolioXirr,
      xirrCoverage: valued.length && sum(valued, 'valuePaise') ? datedValue / sum(valued, 'valuePaise') : 0,
      asOf: holdings.filter((h) => h.live).map((h) => h.priceDate).filter(Boolean).sort().at(-1) ?? null
    },
    categories: [...categories].map(([label, valuePaise]) => ({ label, valuePaise })).sort((a, b) => b.valuePaise - a.valuePaise),
    holdings,
    needsFix: demat.needsFix.map((h) => ({ isin: h.isin, name: tidy(prices.funds?.[h.isin]?.name || prices.stocks?.[h.isin]?.name || h.name), units: h.units })),
    sync,
    dematCas: casCheck(ledger, dematCas),
    funds: cas ? { uploadedAt: cas.uploadedAt, statementTo: cas.statementTo, count: casHoldings.length } : null,
    priceChecks: { funds: prices.checks?.funds ?? null, stocks: prices.checks?.stocks ?? null }
  };
}

// Load holdings, refresh stale prices, value everything. Used by the dashboard and the email.
export async function currentPortfolio({ force = false } = {}) {
  if (force) await fillMissingCosts().catch(() => {});
  const loaded = await loadHoldings();
  const isins = [...loaded.demat.holdings, ...loaded.demat.needsFix, ...loaded.casHoldings].map((h) => h.isin).filter(Boolean);
  const [prices, sync] = await Promise.all([refreshPrices({ isins, force }), syncStatus(loaded.ledger)]);
  return valuePortfolio({ ...loaded, sync }, prices);
}
