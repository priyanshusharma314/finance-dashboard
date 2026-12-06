import { redis } from './redis.js';
import { rowId } from './cdsl.js';
import { navBefore } from './prices.js';

// Demat holdings are rebuilt from a ledger of every CDSL credit/debit email, so units are exact and
// update the evening they change. Keys:
//   dhan:demat:ledger     hash  rowId -> transaction (ISIN, units, credit/debit, time, cost)
//   dhan:demat:overrides  hash  ISIN -> { unitsOffset, avgPricePaise } set from the dashboard, for
//                         holdings that predate your email history or need a known buy price
//   dhan:demat:lastsync   time the Gmail sync last checked in
//   dhan:demat:unreadable count of CDSL emails with neither transaction nor pledge rows

const LEDGER = 'dhan:demat:ledger';
const OVERRIDES = 'dhan:demat:overrides';
const LAST_SYNC = 'dhan:demat:lastsync';
const UNPARSED = 'dhan:demat:unreadable'; // was dhan:demat:unparsed, which also counted pledge notices
const STAMP_DUTY = 0.00005; // 0.005% on mutual fund purchases, deducted before units are allotted.
const DUST = 0.0005;

const istDay = (iso) => new Date(new Date(iso).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

function parseHash(flat) {
  const out = {};
  for (let i = 0; i + 1 < (flat?.length ?? 0); i += 2) {
    try { out[flat[i]] = JSON.parse(flat[i + 1]); } catch { /* skip a corrupt entry */ }
  }
  return out;
}

export const loadLedger = async () => Object.values(parseHash((await redis(['HGETALL', LEDGER])).result));
export const loadOverrides = async () => parseHash((await redis(['HGETALL', OVERRIDES])).result);

// Cost of a mutual fund purchase: units × the NAV it was allotted at, plus stamp duty. This matches
// the rupee amount actually paid (verified on real SIPs). Shares and ETFs have no price in the
// email, so their cost stays unknown unless you enter an average price.
async function costOf(row) {
  if (row.kind !== 'credit' || !row.isin.startsWith('INF')) return { costStatus: 'unavailable' };
  try {
    const nav = await navBefore(row.isin, istDay(row.at));
    if (!nav) return { costStatus: 'unavailable' };
    return { costStatus: 'ok', costPaise: Math.round(((row.units * nav.nav) / (1 - STAMP_DUTY)) * 100), nav: nav.nav, navDate: nav.date };
  } catch {
    return { costStatus: 'pending' }; // NAV history source unreachable; retried later.
  }
}

// Stores new rows (duplicates are ignored). Returns how many were new.
export async function recordRows(rows) {
  if (!rows.length) return 0;
  const withIds = rows.map((row) => ({ ...row, id: rowId(row) }));
  const existing = (await redis(['HMGET', LEDGER, ...withIds.map((r) => r.id)])).result ?? [];
  let added = 0;
  for (const [i, row] of withIds.entries()) {
    if (existing[i]) continue;
    const stored = { ...row, ...(await costOf(row)), recordedAt: new Date().toISOString() };
    added += Number((await redis(['HSETNX', LEDGER, row.id, JSON.stringify(stored)])).result) || 0;
  }
  return added;
}

export async function fillMissingCosts() {
  const pending = (await loadLedger()).filter((row) => row.costStatus === 'pending');
  for (const row of pending) {
    const cost = await costOf(row);
    if (cost.costStatus !== 'pending') await redis(['HSET', LEDGER, row.id, JSON.stringify({ ...row, ...cost })]);
  }
  return pending.length;
}

export const markSync = () => redis(['SET', LAST_SYNC, new Date().toISOString()]);
export const countUnparsed = () => redis(['INCR', UNPARSED]);

export async function syncStatus(ledger) {
  const [last, unparsed] = await Promise.all([redis(['GET', LAST_SYNC]), redis(['GET', UNPARSED])]);
  return {
    lastSyncAt: last.result ?? null,
    transactions: ledger.length,
    firstTransactionAt: ledger.map((r) => r.at).sort()[0] ?? null,
    latestTransactionAt: ledger.map((r) => r.at).sort().at(-1) ?? null,
    unparsedEmails: Number(unparsed.result ?? 0)
  };
}

// Units and cost per ISIN. Average-cost method: a debit (redemption/sale) removes cost in
// proportion to the units it removes.
export function holdingsFromLedger(ledger, overrides = {}) {
  const byIsin = new Map();
  for (const row of [...ledger].sort((a, b) => (a.at < b.at ? -1 : 1))) {
    const h = byIsin.get(row.isin) ?? { isin: row.isin, name: row.name, units: 0, costPaise: 0, costKnown: true, transactions: 0, missingHistory: false };
    h.transactions += 1;
    if (row.kind === 'credit') {
      h.units += row.units;
      if (row.costStatus === 'ok') h.costPaise += row.costPaise; else h.costKnown = false;
    } else {
      if (h.units > DUST) h.costPaise -= h.costPaise * Math.min(1, row.units / h.units);
      h.units -= row.units;
      if (h.units < -DUST) h.missingHistory = true; // sold more than the emails show was bought
    }
    byIsin.set(row.isin, h);
  }

  for (const [isin, o] of Object.entries(overrides)) {
    const h = byIsin.get(isin) ?? { isin, name: o.name ?? isin, units: 0, costPaise: 0, costKnown: false, transactions: 0, missingHistory: false };
    h.units += o.unitsOffset ?? 0;
    h.edited = true;
    if (h.units >= -DUST) h.missingHistory = false;
    if (o.avgPricePaise != null) { h.costPaise = h.units * o.avgPricePaise; h.costKnown = true; }
    byIsin.set(isin, h);
  }

  const holdings = [];
  const needsFix = [];
  for (const h of byIsin.values()) {
    h.units = Math.round(h.units * 1000) / 1000;
    h.costPaise = h.costKnown ? Math.round(h.costPaise) : null;
    delete h.costKnown;
    if (h.missingHistory || h.units < -DUST) needsFix.push(h);
    else if (h.units > DUST) holdings.push(h);
  }
  return { holdings, needsFix };
}

// Sets a holding to `quantity` units, keeping future CDSL credits/debits applying on top.
export async function setHolding({ isin, name, quantity, avgPricePaise }) {
  const { holdings, needsFix } = holdingsFromLedger((await loadLedger()).filter((r) => r.isin === isin));
  const ledgerUnits = (holdings[0] ?? needsFix[0])?.units ?? 0;
  const override = { unitsOffset: Math.round((quantity - ledgerUnits) * 1000) / 1000, avgPricePaise: avgPricePaise ?? null, name };
  await redis(['HSET', OVERRIDES, isin, JSON.stringify(override)]);
}

export const clearOverride = (isin) => redis(['HDEL', OVERRIDES, isin]);
