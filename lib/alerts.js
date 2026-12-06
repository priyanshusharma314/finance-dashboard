import crypto from 'node:crypto';
import { merchantKey } from './categories.js';
import { redis } from './redis.js';

// Repeating charges and things worth a second look, worked out from your own transactions (no AI):
//   subscriptions  charges to the same merchant for (nearly) the same amount every month, quarter
//                  or year; a later charge at a different amount on schedule is a price change
//   alerts         a new repeating charge, a price rise, the same charge twice within minutes, and
//                  a payment far bigger than usual for that merchant
// Investments (SIPs) and card bill payments are never subscriptions.
// Hidden alerts and "not a subscription" are kept in dhan:watch:hidden (id -> when).

const HIDDEN = 'dhan:watch:hidden';
const DAY = 864e5;
const CADENCES = [
  { id: 'monthly', days: 30, min: 26, max: 35, perMonth: 1 },
  { id: 'quarterly', days: 91, min: 84, max: 98, perMonth: 1 / 3 },
  { id: 'yearly', days: 365, min: 350, max: 380, perMonth: 1 / 12 }
];
const NOT_RECURRING = new Set(['investments', 'cardbill']);
// Two equal payments a month apart at these is usually coincidence, not a subscription. Transfers
// need three too: UPI autopay payees often read as transfers (their name has an @), and so does rent.
const TWO_IS_CHANCE = new Set(['food', 'groceries', 'travel', 'shopping', 'health', 'transfers']);
const SAME = 0.03; // amounts within 3% are the same charge (GST rounding, forex)
const DUPLICATE_MINUTES = 10;
const DUPLICATE_MIN_PAISE = 100_00;
const UNUSUAL_TIMES = 3;
const UNUSUAL_EXTRA_PAISE = 1_000_00;
const UNUSUAL_HISTORY = 4;
export const ALERT_DAYS = 45; // how long an alert stays on the dashboard

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
const txKey = (tx) => tx.id ?? `${tx.receivedAt}|${tx.amountPaise}|${tx.merchant}|${tx.accountHint ?? ''}`;
const close = (a, b, tolerance) => Math.abs(a - b) <= tolerance * Math.max(a, b);
const ymd = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const brief = (tx) => ({ merchant: tx.merchant, amountPaise: tx.amountPaise, receivedAt: tx.receivedAt, bank: tx.bank, accountHint: tx.accountHint ?? null, card: Boolean(tx.card) });

// Chains of charges (oldest first) to one merchant at a steady cadence and amount.
function chainsOf(charges) {
  const t = charges.map((c) => Date.parse(c.receivedAt));
  const used = new Set();
  const chains = [];
  for (let i = charges.length - 1; i >= 0; i -= 1) {
    if (used.has(i)) continue;
    for (const cadence of CADENCES) {
      const chain = [i];
      let cur = i;
      for (;;) {
        let best = -1;
        let bestErr = Infinity;
        for (let j = cur - 1; j >= 0; j -= 1) {
          const gap = (t[cur] - t[j]) / DAY;
          if (gap > cadence.max) break;
          if (gap < cadence.min || used.has(j) || !close(charges[j].amountPaise, charges[cur].amountPaise, SAME)) continue;
          if (Math.abs(gap - cadence.days) < bestErr) { best = j; bestErr = Math.abs(gap - cadence.days); }
        }
        if (best < 0) break;
        chain.unshift(best);
        cur = best;
      }
      if (chain.length >= 2) {
        chain.forEach((k) => used.add(k));
        chains.push({ cadence, idx: chain });
        break;
      }
    }
  }
  // A charge on schedule after a chain ends, at a new amount, is a price change: the chain carries on
  // at the new price (joining a later chain at that price, or taking a lone charge).
  chains.sort((a, b) => a.idx[0] - b.idx[0]);
  for (const chain of [...chains]) {
    if (!chains.includes(chain)) continue;
    const end = chain.idx.at(-1);
    for (let k = end + 1; k < charges.length; k += 1) {
      const gap = (t[k] - t[end]) / DAY;
      if (gap > chain.cadence.max) break;
      if (gap < chain.cadence.min) continue;
      const ratio = charges[k].amountPaise / charges[end].amountPaise;
      if (close(charges[k].amountPaise, charges[end].amountPaise, SAME) || ratio < 0.5 || ratio > 2) continue;
      const next = chains.find((c) => c.idx[0] === k && c.cadence.id === chain.cadence.id);
      if (next) {
        next.idx = [...chain.idx, ...next.idx];
        next.change = { fromPaise: charges[end].amountPaise, toPaise: charges[k].amountPaise, at: charges[k].receivedAt, tx: charges[k] };
        chains.splice(chains.indexOf(chain), 1);
      } else if (!used.has(k)) {
        used.add(k);
        chain.idx.push(k);
        chain.change = { fromPaise: charges[end].amountPaise, toPaise: charges[k].amountPaise, at: charges[k].receivedAt, tx: charges[k] };
      } else continue;
      break;
    }
  }
  return chains;
}

// { subscriptions, alerts } from categorised rows (any order). `now` is a Date or ms.
export function watchList(rows, now = Date.now()) {
  const nowMs = new Date(now).getTime();
  const debits = rows.filter((r) => r.kind === 'debit' && Number.isFinite(r.amountPaise) && r.amountPaise > 0)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const dataStart = debits.length ? Date.parse(debits[0].receivedAt) : nowMs;
  const alerts = [];
  const subscriptions = [];

  const byMerchant = new Map();
  for (const tx of debits) {
    const key = merchantKey(tx.merchant);
    if (!key) continue;
    byMerchant.set(key, [...(byMerchant.get(key) ?? []), tx]);
  }

  for (const [key, charges] of byMerchant) {
    const candidates = charges.filter((c) => !NOT_RECURRING.has(c.category));
    const chains = chainsOf(candidates);
    for (const chain of chains) {
      const list = chain.idx.map((k) => candidates[k]);
      const first = list[0];
      const last = list.at(-1);
      // Two charges are only a pattern when nothing else was paid to that merchant in between, and
      // when it's the merchant's only pattern (a busy merchant throws up equal amounts by chance).
      const between = charges.filter((c) => c.receivedAt > first.receivedAt && c.receivedAt < last.receivedAt && !list.includes(c)).length;
      const steady = list.length >= 3
        || (chains.length === 1 && between === 0 && close(first.amountPaise, last.amountPaise, 0.01) && !TWO_IS_CHANCE.has(last.category) && last.amountPaise >= 50_00);
      if (!steady) continue;
      const lastMs = Date.parse(last.receivedAt);
      const active = nowMs - lastMs <= (chain.cadence.max + 7) * DAY;
      if (!active) continue;
      const id = `sub:${hash(`${key}|${chain.cadence.id}`)}`;
      subscriptions.push({
        id,
        merchant: last.merchant,
        category: last.category,
        cadence: chain.cadence.id,
        amountPaise: last.amountPaise,
        monthlyPaise: Math.round(last.amountPaise * chain.cadence.perMonth),
        count: list.length,
        firstAt: first.receivedAt,
        lastAt: last.receivedAt,
        nextDate: ymd(lastMs + chain.cadence.days * DAY),
        bank: last.bank,
        accountHint: last.accountHint ?? null,
        card: Boolean(last.card),
        change: chain.change ? { fromPaise: chain.change.fromPaise, toPaise: chain.change.toPaise, at: chain.change.at } : null
      });
      // New: we'd have seen an earlier charge if there was one, and it only just started repeating.
      const firstMs = Date.parse(first.receivedAt);
      if (list.length <= 3 && firstMs - dataStart >= chain.cadence.max * DAY) {
        const confirmed = list[1];
        alerts.push({ id: `new:${hash(`${key}|${first.receivedAt}`)}`, type: 'new', at: confirmed.receivedAt, cadence: chain.cadence.id, subscription: id, firstAt: first.receivedAt, tx: brief(confirmed) });
      }
      if (chain.change && chain.change.toPaise > chain.change.fromPaise) {
        alerts.push({ id: `price:${hash(txKey(chain.change.tx))}`, type: 'price', at: chain.change.at, cadence: chain.cadence.id, subscription: id, fromPaise: chain.change.fromPaise, toPaise: chain.change.toPaise, tx: brief(chain.change.tx) });
      }
    }

    // Far bigger than usual for this merchant, against the past year.
    for (const [i, tx] of charges.entries()) {
      if (tx.category === 'investments' || tx.cardBill || tx.category === 'cardbill') continue;
      const txMs = Date.parse(tx.receivedAt);
      if (nowMs - txMs > ALERT_DAYS * DAY) continue;
      const before = charges.slice(0, i).filter((c) => txMs - Date.parse(c.receivedAt) <= 365 * DAY);
      if (before.length < UNUSUAL_HISTORY) continue;
      const usual = median(before.map((c) => c.amountPaise));
      if (tx.amountPaise >= UNUSUAL_TIMES * usual && tx.amountPaise - usual >= UNUSUAL_EXTRA_PAISE) {
        alerts.push({ id: `big:${hash(txKey(tx))}`, type: 'big', at: tx.receivedAt, usualPaise: Math.round(usual), times: tx.amountPaise / usual, tx: brief(tx) });
      }
    }
  }

  // The same charge twice within minutes: same merchant, amount and account. Statement rows have no
  // time of day, so only SMS alerts are compared.
  const recent = debits.filter((tx) => tx.source !== 'statement' && nowMs - Date.parse(tx.receivedAt) <= ALERT_DAYS * DAY && tx.amountPaise >= DUPLICATE_MIN_PAISE);
  for (let i = 1; i < recent.length; i += 1) {
    const tx = recent[i];
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = recent[j];
      if (Date.parse(tx.receivedAt) - Date.parse(prev.receivedAt) > DUPLICATE_MINUTES * 60_000) break;
      if (prev.merchant === tx.merchant && prev.amountPaise === tx.amountPaise && prev.bank === tx.bank && (prev.accountHint ?? null) === (tx.accountHint ?? null)) {
        alerts.push({ id: `dup:${hash(txKey(tx))}`, type: 'duplicate', at: tx.receivedAt, firstAt: prev.receivedAt, tx: brief(tx) });
        break;
      }
    }
  }

  return {
    subscriptions: subscriptions.sort((a, b) => b.monthlyPaise - a.monthlyPaise),
    alerts: alerts.filter((a) => nowMs - Date.parse(a.at) <= ALERT_DAYS * DAY).sort((a, b) => b.at.localeCompare(a.at))
  };
}

export async function loadHidden() {
  try { return new Set((await redis(['HKEYS', HIDDEN])).result ?? []); } catch { return new Set(); }
}

// Drops what you've hidden; alerts about a subscription you said isn't one go too.
export function withoutHidden(watch, hidden) {
  const subscriptions = watch.subscriptions.filter((s) => !hidden.has(s.id));
  const alerts = watch.alerts.filter((a) => !hidden.has(a.id) && !(a.subscription && hidden.has(a.subscription)));
  return {
    subscriptions,
    monthlyPaise: subscriptions.reduce((s, x) => s + x.monthlyPaise, 0),
    alerts,
    hidden: hidden.size
  };
}

export const ALERT_ID = /^(?:sub|new|price|big|dup):[a-f0-9]{16}$/;
export const hide = (id) => redis(['HSET', HIDDEN, id, new Date().toISOString()]);
export const unhideAll = () => redis(['DEL', HIDDEN]);
