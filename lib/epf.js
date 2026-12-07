import crypto from 'node:crypto';
import { redis } from './redis.js';

// EPF balance from EPFO's WhatsApp bot reply ("Your EPF Balance … Total PF Balance: ₹… Member ID: …").
// The bot asks for an OTP each time, so this can't run by itself: you forward the reply to Kosh's
// WhatsApp bot, or paste it on the dashboard (one or several Member IDs, or a pasted chat export).
// Forwarded passbook PDFs are read by api/ingest/statement.py into the same keys. What's kept per PF account: the
// total, your share, your employer's share, the pension figure, the latest contribution date and when
// you checked. The Member ID itself isn't stored, only a hash of it and its last 4 digits.
//   dhan:epf          memberKey -> the latest check
//   dhan:epf:history  memberKey|lastContribution|totalPaise -> that check (to show the change)
//   dhan:epf:passbook memberKey -> the EPFO passbook forwarded to the WhatsApp bot (employer name,
//                     yearly totals and interest, monthly contributions; api/ingest/statement.py)

const LATEST = 'dhan:epf';
const HISTORY = 'dhan:epf:history';
const PASSBOOK = 'dhan:epf:passbook';
const DAY = 864e5;
const ACTIVE_DAYS = 45; // a contribution within this long of the check means your current employer

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
const toPaise = (text) => Math.round(Number(String(text).replace(/,/g, '')) * 100);
const money = String.raw`(?:₹|rs\.?|inr)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)`;
const field = (label) => new RegExp(String.raw`${label}\s*:?\s*${money}`, 'i');
const TOTAL = field(String.raw`total\s+pf\s+balance`);
const EMPLOYEE = field(String.raw`employee(?:'s)?\s+share`);
const EMPLOYER = field(String.raw`employer(?:'s)?\s+share`);
const PENSION = field(String.raw`pension(?:\s+contribution)?`);
const LATEST_ON = /latest\s+contribution\s*:?\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/i;
const MEMBER = /member\s+id\s*:?\s*([A-Z0-9]{10,32})\b/i;
// A WhatsApp chat line's time: "[07/12/26, 2:12:40 PM] EPFO: …" (iPhone) or "07/12/2026, 14:12 - EPFO: …".
const CHAT_TIME = /^\[?(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])?\.?\s*m?\.?\]?\s*(?:-\s*)?[^:\n]{1,40}:/gim;

export const looksLikeEpf = (text) => /total\s+pf\s+balance/i.test(text) && /\bepf\b|member\s+id|\buan\b/i.test(text);

const year4 = (y) => (y.length === 2 ? `20${y}` : y);
const ymdOf = (d, m, y) => `${year4(y)}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
const validYmd = (ymd) => /^\d{4}-\d{2}-\d{2}$/.test(ymd) && !Number.isNaN(Date.parse(`${ymd}T00:00:00Z`)) && new Date(`${ymd}T00:00:00Z`).toISOString().startsWith(ymd);

// WhatsApp copies keep its *bold* / _italic_ marks; exports add direction marks and narrow spaces.
function clean(text) {
  return String(text)
    .replace(/[‎‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[   ]/g, ' ')
    .replace(/[*_~]/g, '')
    .replace(/\r\n?/g, '\n');
}

// The chat time just before `index` (IST), if the text is a chat export or a multi-message copy.
function chatTimeBefore(text, index, from) {
  let found = null;
  for (const m of text.slice(from, index).matchAll(CHAT_TIME)) found = m;
  if (!found) return null;
  const [, d, mo, y, h, mi, s, ap] = found;
  let hour = Number(h);
  if (ap) hour = (hour % 12) + (ap.toLowerCase() === 'p' ? 12 : 0);
  const ymd = ymdOf(d, mo, y);
  if (!validYmd(ymd) || hour > 23) return null;
  const at = Date.parse(`${ymd}T${String(hour).padStart(2, '0')}:${mi}:${s ?? '00'}+05:30`);
  return Number.isFinite(at) ? at : null;
}

// Every balance reply in the text: [{ memberId, totalPaise, employeePaise, employerPaise, pensionPaise,
// lastContribution, checkedAt }]. checkedAt is the chat time when there is one, else `now`.
export function parseEpf(rawText, now = new Date()) {
  const text = clean(rawText);
  const nowMs = new Date(now).getTime();
  const starts = [...text.matchAll(/total\s+pf\s+balance/gi)].map((m) => m.index);
  const found = starts.map((start, i) => {
    const block = text.slice(start, starts[i + 1] ?? start + 1500);
    const total = block.match(TOTAL);
    if (!total) return null;
    const pick = (pattern) => { const m = block.match(pattern); return m ? toPaise(m[1]) : null; };
    const latest = block.match(LATEST_ON);
    const lastContribution = latest ? ymdOf(latest[1], latest[2], latest[3]) : null;
    const chatAt = chatTimeBefore(text, start, i ? starts[i - 1] : 0);
    return {
      memberId: block.match(MEMBER)?.[1]?.toUpperCase() ?? null,
      totalPaise: toPaise(total[1]),
      employeePaise: pick(EMPLOYEE),
      employerPaise: pick(EMPLOYER),
      pensionPaise: pick(PENSION),
      lastContribution: lastContribution && validYmd(lastContribution) ? lastContribution : null,
      checkedAt: new Date(chatAt && chatAt <= nowMs + DAY ? chatAt : nowMs).toISOString()
    };
  }).filter((b) => b && Number.isSafeInteger(b.totalPaise) && b.totalPaise >= 0);
  // A reply you quoted back to the bot repeats the total without the Member ID; when any reply names
  // one, those quotes are dropped.
  return found.some((b) => b.memberId) ? found.filter((b) => b.memberId) : found.slice(-1);
}

// The bot masks the middle of the Member ID ("ABCDE0XXXXXXXXX00012345"); a passbook prints it whole.
// Both keep the 5-letter office code and the last 5 digits, so the key is made from those (the
// passbook reader in api/ingest/statement.py makes the same key).
const keyOf = (memberId) => (memberId ? `pf:${hash(`${memberId.slice(0, 5)}|${memberId.slice(-5)}`)}` : 'pf:default');
const labelOf = (memberId) => memberId?.match(/(\d{4})$/)?.[1] ?? null;

// Saves every balance in the text. { found, added, latest: { asOf } } — added counts new figures
// (a repeat check with nothing new only moves "checked" forward).
export async function ingestEpf(text, { source = 'whatsapp', now = new Date() } = {}) {
  const balances = parseEpf(text, now);
  if (!balances.length) return { found: 0, added: 0, latest: null };
  const keys = [...new Set(balances.map((b) => keyOf(b.memberId)))];
  const stored = (await redis(['HMGET', LATEST, ...keys])).result ?? [];
  const latest = new Map(keys.map((k, i) => [k, stored[i] ? JSON.parse(stored[i]) : null]));
  let added = 0;
  for (const b of balances) {
    const key = keyOf(b.memberId);
    const record = {
      key,
      label: labelOf(b.memberId),
      totalPaise: b.totalPaise,
      employeePaise: b.employeePaise,
      employerPaise: b.employerPaise,
      pensionPaise: b.pensionPaise,
      lastContribution: b.lastContribution,
      checkedAt: b.checkedAt,
      source
    };
    const fieldKey = `${key}|${b.lastContribution ?? ''}|${b.totalPaise}`;
    if (Number((await redis(['HSETNX', HISTORY, fieldKey, JSON.stringify(record)])).result) === 1) added += 1;
    const current = latest.get(key);
    if (!current || current.checkedAt <= record.checkedAt) latest.set(key, record);
  }
  await redis(['HSET', LATEST, ...[...latest].filter(([, r]) => r).flatMap(([k, r]) => [k, JSON.stringify(r)])]);
  const newest = balances.map((b) => b.checkedAt).sort().at(-1);
  return { found: balances.length, accounts: keys.length, added, latest: { asOf: new Date(Date.parse(newest) + 5.5 * 3600e3).toISOString().slice(0, 10) } };
}

// What the dashboard shows: every PF account's latest check, the totals, and how much the total moved
// since the check before (only for accounts checked more than once with a different figure).
export async function loadEpf() {
  let rows;
  let history;
  let books;
  try {
    [rows, history, books] = await Promise.all([redis(['HGETALL', LATEST]), redis(['HGETALL', HISTORY]), redis(['HGETALL', PASSBOOK])]);
  } catch {
    return null;
  }
  const pairs = (list) => { const out = []; for (let i = 0; i + 1 < (list ?? []).length; i += 2) out.push(JSON.parse(list[i + 1])); return out; };
  const past = pairs(history.result);
  const passbooks = new Map(pairs(books.result).map((b) => [b.key, b]));
  const accounts = pairs(rows.result).map((a) => {
    const before = past.filter((h) => h.key === a.key && h.checkedAt < a.checkedAt && h.totalPaise !== a.totalPaise).sort((x, y) => x.checkedAt.localeCompare(y.checkedAt)).at(-1);
    const active = Boolean(a.lastContribution) && Date.parse(a.checkedAt) - Date.parse(`${a.lastContribution}T12:00:00+05:30`) <= ACTIVE_DAYS * DAY;
    const book = passbooks.get(a.key);
    const passbook = book ? {
      printedAt: book.printedAt,
      years: book.years.map((y) => ({ fy: y.fy, contributions: y.contributions ?? null, interest: y.interest ?? null, withdrawals: y.withdrawals ?? null, transfersIn: y.transfersIn ?? null, closing: y.closing ?? null })),
      months: book.entries.filter((e) => e.kind === 'contribution').map((e) => ({ month: e.month, paise: e.employeePaise + e.employerPaise })).sort((x, y) => x.month.localeCompare(y.month)).slice(-24)
    } : null;
    return { ...a, employer: book?.employer ?? null, passbook, active, changePaise: before ? a.totalPaise - before.totalPaise : null, changeSince: before?.checkedAt ?? null };
  }).sort((x, y) => (y.lastContribution ?? '').localeCompare(x.lastContribution ?? '') || y.totalPaise - x.totalPaise);
  if (!accounts.length) return { accounts: [] };
  const sum = (field) => accounts.reduce((s, a) => s + (a[field] ?? 0), 0);
  const changed = accounts.filter((a) => a.changePaise !== null);
  // Interest credited per financial year, from every passbook forwarded so far.
  const interestByFy = new Map();
  for (const a of accounts) {
    for (const y of a.passbook?.years ?? []) {
      const paise = (y.interest?.employeePaise ?? 0) + (y.interest?.employerPaise ?? 0);
      if (paise > 0) interestByFy.set(y.fy, (interestByFy.get(y.fy) ?? 0) + paise);
    }
  }
  const interest = [...interestByFy].sort(([x], [y]) => x.localeCompare(y)).map(([fy, paise]) => ({ fy, paise }));
  return {
    accounts,
    totalPaise: sum('totalPaise'),
    employeePaise: sum('employeePaise'),
    employerPaise: sum('employerPaise'),
    pensionPaise: sum('pensionPaise'),
    interestPaise: accounts.some((a) => a.passbook) ? interest.reduce((t, y) => t + y.paise, 0) : null,
    interest,
    checkedAt: accounts.map((a) => a.checkedAt).sort().at(-1),
    changePaise: changed.length ? changed.reduce((s, a) => s + a.changePaise, 0) : null,
    changeSince: changed.length ? changed.map((a) => a.changeSince).sort()[0] : null
  };
}

export const EPF_KEY = /^pf:(?:[a-f0-9]{16}|default)$/;

// Forget a PF account (a merged or mistaken one) and its past checks.
export async function removeEpf(key) {
  const history = (await redis(['HKEYS', HISTORY])).result ?? [];
  const fields = history.filter((f) => f.startsWith(`${key}|`));
  await Promise.all([redis(['HDEL', LATEST, key]), redis(['HDEL', PASSBOOK, key]), ...fields.map((f) => redis(['HDEL', HISTORY, f]))]);
}

const day = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

// The reply for the Shortcut and the dashboard: what was read, without the amounts.
export function epfReply(response, { found, accounts, added, latest }) {
  if (!found) return response.status(422).json({ error: "Couldn't find an EPF balance in that. Share or copy the EPFO bot's “Your EPF Balance” reply." });
  const what = accounts > 1 ? `${accounts} PF accounts` : 'your EPF balance';
  return response.status(added ? 201 : 200).json({
    ok: true, epf: true, found, accounts, added, asOf: latest.asOf,
    message: added ? `Saved ${what} as on ${day(latest.asOf)}.` : `No change since your last check. Marked as checked on ${day(latest.asOf)}.`
  });
}
