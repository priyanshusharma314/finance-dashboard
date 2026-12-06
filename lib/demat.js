import { redis } from './redis.js';
import { rowId } from './cdsl.js';
import { navBefore } from './prices.js';

// Demat holdings are rebuilt from a ledger of every CDSL credit/debit email, so units are exact and
// update the evening they change. Keys:
//   dhan:demat:ledger     hash  rowId -> transaction (ISIN, units, credit/debit, time, cost)
//   dhan:demat:overrides  hash  ISIN -> { units, setAt, avgPricePaise } set from the dashboard, for
//                         holdings that predate your email history or need a known buy price
//                         (older entries: { unitsOffset, avgPricePaise })
//   dhan:demat:cas        hash  as-on date -> monthly CDSL CAS holdings (api/ingest/statement.py)
//   dhan:demat:lastsync   time the Gmail sync last checked in
//   dhan:demat:unreadable count of CDSL emails with neither transaction nor pledge rows

const LEDGER = 'dhan:demat:ledger';
const OVERRIDES = 'dhan:demat:overrides';
const LAST_SYNC = 'dhan:demat:lastsync';
const UNPARSED = 'dhan:demat:unreadable'; // was dhan:demat:unparsed, which also counted pledge notices
const CAS = 'dhan:demat:cas';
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

const round3 = (n) => Math.round(n * 1000) / 1000;
const endOfDayIst = (date) => new Date(`${date}T23:59:59.999+05:30`).toISOString();

// The latest CDSL CAS (api/ingest/statement.py), or null.
export async function loadCas() {
  const all = Object.values(parseHash((await redis(['HGETALL', CAS])).result));
  return all.filter((c) => c?.asOf && Array.isArray(c.accounts)).sort((a, b) => b.asOf.localeCompare(a.asOf))[0] ?? null;
}

// ISIN -> { units, name, accounts } from a CAS, summed over its demat accounts.
function casUnits(cas) {
  const byIsin = new Map();
  for (const account of cas?.accounts ?? []) {
    for (const h of account.holdings ?? []) {
      const entry = byIsin.get(h.isin) ?? { units: 0, name: h.name, accounts: [] };
      entry.units += h.units;
      if (h.units > 0) entry.accounts.push(account.dp);
      byIsin.set(h.isin, entry);
    }
  }
  return byIsin;
}

// Average-cost method: a debit (redemption/sale) removes cost in proportion to the units it removes.
// `flows` are the dated purchases behind the units still held (for XIRR), shrunk the same way, so
// they always add up to the cost. null when any purchase's date or amount is unknown.
function replay(rows, start = { units: 0, costPaise: 0, costKnown: true, flows: [] }) {
  const h = { ...start, flows: start.flows ? [...start.flows] : null, missingHistory: false };
  for (const row of rows) {
    if (row.kind === 'credit') {
      h.units += row.units;
      if (row.costStatus === 'ok') {
        h.costPaise += row.costPaise;
        h.flows?.push({ date: row.navDate ?? istDay(row.at), paise: row.costPaise });
      } else { h.costKnown = false; h.flows = null; }
    } else {
      if (h.units > DUST) {
        const keep = 1 - Math.min(1, row.units / h.units);
        h.costPaise *= keep;
        h.flows = h.flows?.map((f) => ({ ...f, paise: f.paise * keep })) ?? null;
      }
      h.units -= row.units;
      if (h.units < -DUST) h.missingHistory = true; // sold more than the emails show was bought
    }
  }
  return h;
}

// Units and cost per ISIN, from the CDSL email ledger plus two kinds of anchor that say "on this
// date you held exactly N units": the latest CAS (as on its date, end of day) and a holding you set
// on the dashboard (as at the moment you saved it). The newest anchor wins; ledger rows after it
// apply on top, so a CAS never undoes a newer email, and an old email never undoes a newer CAS.
// Cost carries over from the ledger when the ledger agrees with the anchor's units, or from the
// average price you entered; otherwise it is unknown.
// Older dashboard edits (saved before anchors) are an offset on the ledger; a CAS replaces them.
export function holdingsFromLedger(ledger, overrides = {}, cas = null) {
  const rowsOf = new Map();
  for (const row of [...ledger].sort((a, b) => (a.at < b.at ? -1 : 1))) rowsOf.set(row.isin, [...(rowsOf.get(row.isin) ?? []), row]);
  const fromCas = casUnits(cas);
  const casAt = cas ? endOfDayIst(cas.asOf) : null;
  // A CAS covers every demat account under your PAN, so an ISIN it doesn't list was not held on its
  // date. Only trusted when the CAS read cleanly (no warnings), so a misread row never zeroes a holding.
  const casComplete = Boolean(cas) && !(cas.warnings?.length);

  const holdings = [];
  const needsFix = [];
  for (const isin of new Set([...rowsOf.keys(), ...Object.keys(overrides), ...fromCas.keys()])) {
    const rows = rowsOf.get(isin) ?? [];
    const o = overrides[isin];
    const anchors = [
      ...(fromCas.has(isin) ? [{ at: casAt, units: fromCas.get(isin).units, source: 'cas' }]
        : casComplete && rows.some((r) => r.at <= casAt) ? [{ at: casAt, units: 0, source: 'cas' }] : []),
      ...(o?.setAt && Number.isFinite(o.units) ? [{ at: o.setAt, units: o.units, avgPricePaise: o.avgPricePaise ?? null, source: 'edit' }] : [])
    ];
    const anchor = anchors.sort((a, b) => (a.at < b.at ? 1 : -1))[0] ?? null;

    let h;
    if (anchor) {
      const before = replay(rows.filter((r) => r.at <= anchor.at));
      const agrees = before.costKnown && !before.missingHistory && Math.abs(before.units - anchor.units) <= DUST;
      // An average price you typed has no purchase dates, so it gives a gain but no XIRR.
      const cost = anchor.avgPricePaise != null ? { costPaise: anchor.units * anchor.avgPricePaise, costKnown: true, flows: null }
        : agrees ? { costPaise: before.costPaise, costKnown: true, flows: before.flows } : { costPaise: 0, costKnown: false, flows: null };
      h = replay(rows.filter((r) => r.at > anchor.at), { units: anchor.units, ...cost });
    } else {
      h = replay(rows);
      if (o && !o.setAt) h.units += o.unitsOffset ?? 0;
      if (h.units >= -DUST && o && !o.setAt) h.missingHistory = false;
    }
    // An average price from an older edit applies to the whole holding, as it always has.
    if (o && !o.setAt && o.avgPricePaise != null && anchor?.source !== 'edit') { h.costPaise = h.units * o.avgPricePaise; h.costKnown = true; h.flows = null; }
    if (o && !o.setAt && o.unitsOffset) h.flows = null; // units no longer match the dated purchases

    const units = round3(h.units);
    const out = {
      isin,
      name: rows.at(-1)?.name ?? o?.name ?? fromCas.get(isin)?.name ?? isin,
      units,
      costPaise: h.costKnown ? Math.round(h.costPaise) : null,
      flows: h.costKnown && h.flows?.length ? h.flows.map((f) => ({ date: f.date, paise: Math.round(f.paise) })) : null,
      transactions: rows.length,
      missingHistory: h.missingHistory,
      edited: Boolean(o && (anchor?.source === 'edit' || !o.setAt)),
      ...(anchor ? { anchor: anchor.source, anchorAt: anchor.at } : {}),
      ...(fromCas.get(isin)?.accounts.length ? { accounts: fromCas.get(isin).accounts } : {})
    };
    if (out.missingHistory || units < -DUST) needsFix.push(out);
    else if (units > DUST) holdings.push(out);
  }
  return { holdings, needsFix };
}

// The CAS checked against the CDSL emails: for each ISIN, the units the emails add up to on the CAS
// date vs the units in the CAS. A difference means emails are missing (often: holdings bought
// before your email history starts) and the CAS figure is the one used.
export function casCheck(ledger, cas) {
  if (!cas) return null;
  const at = endOfDayIst(cas.asOf);
  const fromCas = casUnits(cas);
  const byIsin = new Map();
  for (const row of [...ledger].sort((a, b) => (a.at < b.at ? -1 : 1))) {
    if (row.at > at) continue;
    const h = byIsin.get(row.isin) ?? { units: 0, name: row.name };
    h.units += row.kind === 'credit' ? row.units : -row.units;
    byIsin.set(row.isin, h);
  }
  const differences = [];
  for (const isin of new Set([...fromCas.keys(), ...byIsin.keys()])) {
    const emailUnits = round3(byIsin.get(isin)?.units ?? 0);
    const casUnitsHeld = round3(fromCas.get(isin)?.units ?? 0);
    if (Math.abs(emailUnits - casUnitsHeld) > DUST) differences.push({ isin, name: fromCas.get(isin)?.name ?? byIsin.get(isin)?.name ?? isin, emailUnits, casUnits: casUnitsHeld });
  }
  return {
    asOf: cas.asOf,
    importedAt: cas.importedAt ?? null,
    valuePaise: cas.valuePaise ?? null,
    accounts: (cas.accounts ?? []).map((a) => ({ depository: a.depository, dp: a.dp, holdings: (a.holdings ?? []).filter((h) => h.units > 0).length, valuePaise: a.valuePaise })),
    holdings: fromCas.size,
    matched: fromCas.size - differences.filter((d) => fromCas.has(d.isin)).length,
    differences,
    warnings: cas.warnings ?? []
  };
}

// Sets a holding to `quantity` units as of now; later CDSL credits/debits apply on top.
export async function setHolding({ isin, name, quantity, avgPricePaise }) {
  const override = { units: round3(quantity), setAt: new Date().toISOString(), avgPricePaise: avgPricePaise ?? null, name };
  await redis(['HSET', OVERRIDES, isin, JSON.stringify(override)]);
}

export const clearOverride = (isin) => redis(['HDEL', OVERRIDES, isin]);
