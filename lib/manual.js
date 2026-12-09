import crypto from 'node:crypto';
import { CATEGORY_IDS, merchantKey, moveSingle, setSingle } from './categories.js';
import { dropNote, moveNote } from './notes.js';
import { redis, loadTransactions } from './redis.js';
import { bankOf } from './summary.js';

// Payments added by hand from the dashboard: cash, or one whose SMS or card alert never arrived.
// They sit in the same list as the SMS ones (dhan:transactions) with source "manual", so every total,
// chart and answer counts them the same way. Each can be edited or removed again by its id.
//
// Counting a payment twice is the risk, so it is guarded both ways: adding one Kosh already seems to
// have is refused unless forced, and when the SMS or card alert for a hand-added payment arrives later
// the alert takes its place (absorbManual).
//
// A bank account's statement is the truth for its period (lib/statements.js), so a hand-added payment
// from that account on a date a statement already covers would not be counted: it is turned away here.

const LIST = 'dhan:transactions';
const STATEMENTS_KEY = 'dhan:statements';
export const MANUAL_ID = /^manual:[a-f0-9]{16}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PAISE = 10_00_00_000 * 100; // ₹10 crore
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istDay = (ms) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
const DAY_MS = 864e5;
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const shortDay = (iso) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const hintsAgree = (a, b) => !a || !b || String(a).endsWith(String(b)) || String(b).endsWith(String(a));
const sameAccount = (a, b) => bankOf(a) === bankOf(b) && Boolean(a.card) === Boolean(b.card) && hintsAgree(a.accountHint, b.accountHint);

// The account named must be one Kosh already knows (from an SMS, a card alert or a statement).
async function resolveAccount(account, kind, date, transactions) {
  if (account === undefined || account === null || account === 'cash') return { bank: 'Cash', accountHint: null };
  const bank = String(account.bank ?? '').trim();
  const accountHint = account.accountHint === null || account.accountHint === undefined ? null : String(account.accountHint);
  const card = account.card === true;
  if (!bank || bank.length > 30 || (accountHint !== null && !/^\d{3,6}$/.test(accountHint))) return { error: 'Pick where it was paid from.' };
  if (card && kind === 'credit') return { error: 'For money received, pick a bank account or cash.' };

  const flat = await redis(['HGETALL', STATEMENTS_KEY]);
  const statements = [];
  for (let i = 1; i < (flat.result ?? []).length; i += 2) { try { statements.push(JSON.parse(flat.result[i])); } catch { /* skip a damaged entry */ } }
  const known = transactions.some((tx) => tx && bankOf(tx) === bank && Boolean(tx.card) === card) || (!card && statements.some((s) => s?.bank === bank));
  if (!known) return { error: 'Pick where it was paid from.' };

  const covers = (s) => s?.bank === bank && s.accountHint && hintsAgree(s.accountHint, accountHint);
  if (!card && statements.some((s) => covers(s) && s.periodFrom <= date && date <= s.periodTo)) {
    return { error: `Your ${bank} statement already covers that date, and Kosh counts that account from the statement. Add it as cash if it was cash.` };
  }
  return { bank, accountHint, ...(card ? { card: true } : {}) };
}

// What the form (or a chat message) says about the payment, checked: { kind, amountPaise, merchant,
// date, category, today } or { error }.
function readFields(body, now) {
  const kind = body.kind === 'debit' || body.kind === 'credit' ? body.kind : null;
  if (!kind) return { error: 'Say whether the money went out or came in.' };
  const amountPaise = Number(body.amountPaise);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > MAX_PAISE) return { error: 'Enter the amount.' };
  const merchant = String(body.merchant ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (merchant.length < 2) return { error: kind === 'debit' ? 'Say who you paid.' : 'Say who it came from.' };

  const date = String(body.date ?? '');
  const today = istDay(now.getTime());
  if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00+05:30`))) return { error: 'Pick the date.' };
  if (date > today) return { error: 'Pick today or an earlier date.' };
  if (date < `${Number(today.slice(0, 4)) - 5}${today.slice(4)}`) return { error: 'Pick a date in the last five years.' };

  const category = body.category === undefined || body.category === null || body.category === 'auto' ? null : String(body.category);
  if (category !== null && (kind !== 'debit' || !CATEGORY_IDS.has(category))) return { error: 'Pick one of the categories.' };
  return { kind, amountPaise, merchant, date, category, today };
}

// Already there? From an account: the same amount and direction within a day. Cash has no alerts to
// clash with, and two ₹20 teas in a day are normal, so only the very same entry sent again within two
// minutes (a double tap) counts. Returns { duplicate, error } or null.
function twinOf(transactions, { kind, amountPaise, merchant, date }, account, now) {
  const at = Date.parse(`${date}T12:00:00+05:30`);
  const twin = transactions.find((tx) => tx && tx.kind === kind && tx.amountPaise === amountPaise && tx.receivedAt && sameAccount(tx, account)
    && (account.bank === 'Cash' ? istDay(Date.parse(tx.receivedAt)) === date && merchantKey(tx.merchant) === merchantKey(merchant) && now.getTime() - Date.parse(tx.addedAt ?? 0) <= 2 * 60 * 1000 : Math.abs(Date.parse(`${istDay(Date.parse(tx.receivedAt))}T12:00:00+05:30`) - at) <= DAY_MS));
  return twin ? { duplicate: true, error: `Kosh already shows ${kind === 'credit' ? '+' : '−'}${rupees(amountPaise)} ${kind === 'credit' ? 'from' : 'to'} ${twin.merchant} on ${shortDay(twin.receivedAt)}${account.bank === 'Cash' ? '' : ' for that account'}. Adding it again would count it twice.` } : null;
}

export async function addManual(body, now = new Date()) {
  const fields = readFields(body, now);
  if (fields.error) return fields;
  const { kind, amountPaise, merchant, date, category, today } = fields;

  const transactions = await loadTransactions();
  const account = await resolveAccount(body.account, kind, date, transactions);
  if (account.error) return account;

  if (body.force !== true) {
    const twin = twinOf(transactions, fields, account, now);
    if (twin) return twin;
  }

  const transaction = {
    id: `manual:${crypto.randomBytes(8).toString('hex')}`,
    source: 'manual',
    ...account,
    kind,
    amountPaise,
    balancePaise: null,
    merchant,
    // Today's keep the time they were added; an earlier day sits at midday, like a statement row.
    receivedAt: date === today ? now.toISOString() : new Date(`${date}T12:00:00+05:30`).toISOString(),
    addedAt: now.toISOString(),
    ...(body.via === 'whatsapp' || body.via === 'ask' ? { via: body.via } : {}),
    ...(category ? { pickedCategory: category } : {})
  };
  await redis(['LPUSH', LIST, JSON.stringify(transaction)]);
  await redis(['LTRIM', LIST, '0', '2999']);
  return { ok: true, message: 'Added the transaction.', transaction };
}

// An SMS or card alert has just arrived (api/ingest/sms.js). If the same payment was added by hand
// earlier (same account, direction and amount, within two days), the hand-added one is taken out so the
// alert stands in for it, and the category picked for it moves to the alert. Returns the one replaced.
export async function absorbManual(transaction) {
  if (!transaction || transaction.source === 'manual' || !Number.isFinite(transaction.amountPaise) || !transaction.receivedAt) return null;
  const stored = (await redis(['LRANGE', LIST, '0', '2999'])).result ?? [];
  const at = Date.parse(transaction.receivedAt);
  let best = null;
  for (const text of stored) {
    if (!text.includes('"manual"')) continue;
    let tx;
    try { tx = JSON.parse(text); } catch { continue; }
    if (tx.source !== 'manual' || tx.bank === 'Cash' || tx.kind !== transaction.kind || tx.amountPaise !== transaction.amountPaise || !sameAccount(tx, transaction)) continue;
    const gap = Math.abs(Date.parse(tx.receivedAt) - at);
    if (gap <= 2 * DAY_MS && (!best || gap < best.gap)) best = { tx, text, gap };
  }
  if (!best || Number((await redis(['LREM', LIST, '1', best.text])).result) !== 1) return null;
  await moveSingle(best.tx.id, transaction.id, best.tx.pickedCategory ?? null);
  await moveNote(best.tx.id, transaction.id).catch(() => {});
  return best.tx;
}

// Correct a hand-added payment: any of its fields, checked the same way as a new one. It keeps its id,
// so its note and tags stay. `category` left out keeps how it is filed; a category given is for this
// payment alone and wins over the merchant's; "auto" goes back to the name.
export async function editManual(body, now = new Date()) {
  const id = String(body.id ?? '');
  if (!MANUAL_ID.test(id)) return { error: 'Say which transaction.' };
  const fields = readFields(body, now);
  if (fields.error) return fields;
  const { kind, amountPaise, merchant, date, category, today } = fields;

  const stored = (await redis(['LRANGE', LIST, '0', '2999'])).result ?? [];
  let oldText = null;
  let old = null;
  const others = [];
  for (const text of stored) {
    let tx;
    try { tx = JSON.parse(text); } catch { continue; }
    if (!old && tx?.id === id && tx.source === 'manual') { old = tx; oldText = text; } else others.push(tx);
  }
  if (!old) return { error: 'That transaction is already gone.' };

  const account = await resolveAccount(body.account, kind, date, [...others, old]);
  if (account.error) return account;
  if (body.force !== true) {
    const twin = twinOf(others, fields, account, now);
    if (twin) return twin;
  }

  const keepCategory = body.category === undefined && kind === 'debit';
  const picked = kind !== 'debit' ? null : keepCategory ? old.pickedCategory ?? null : category;
  const transaction = {
    id,
    source: 'manual',
    ...account,
    kind,
    amountPaise,
    balancePaise: null,
    merchant,
    // The same day keeps its time; a new day is today's time now, or midday for an earlier one.
    receivedAt: istDay(Date.parse(old.receivedAt)) === date ? old.receivedAt : date === today ? now.toISOString() : new Date(`${date}T12:00:00+05:30`).toISOString(),
    addedAt: old.addedAt ?? now.toISOString(),
    editedAt: now.toISOString(),
    ...(old.via ? { via: old.via } : {}),
    ...(picked ? { pickedCategory: picked } : {})
  };
  // The new one goes in before the old one comes out, so a failure in between can't lose the payment.
  await redis(['LPUSH', LIST, JSON.stringify(transaction)]);
  await redis(['LREM', LIST, '1', oldText]);
  if (!keepCategory) await setSingle(id, picked ?? 'auto').catch(() => {});
  return { ok: true, message: 'Saved the transaction.', transaction };
}

// The newest payment added from a chat (the WhatsApp bot or Ask Kosh) in the last day: what "undo" removes.
export async function lastChatAdded(now = new Date()) {
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  return (await loadTransactions())
    .filter((tx) => tx?.source === 'manual' && tx.via && tx.addedAt >= since)
    .sort((a, b) => b.addedAt.localeCompare(a.addedAt))[0] ?? null;
}

// Only hand-added payments can be removed. The row is taken out by value, so a push arriving at the
// same moment is safe.
export async function removeManual(id) {
  if (!MANUAL_ID.test(String(id ?? ''))) return { error: 'Say which transaction.' };
  const stored = (await redis(['LRANGE', LIST, '0', '2999'])).result ?? [];
  const row = stored.find((text) => {
    if (!text.includes(id)) return false;
    try { const tx = JSON.parse(text); return tx.id === id && tx.source === 'manual'; } catch { return false; }
  });
  if (!row || Number((await redis(['LREM', LIST, '1', row])).result) !== 1) return { error: 'That transaction is already gone.' };
  // Its own category and note go with it.
  await Promise.all([setSingle(id, 'auto'), dropNote(id)]).catch(() => {});
  return { ok: true, message: 'Removed the transaction.' };
}

// What the dashboard lists under "Added by you": the newest 40, each marked with whether it counts
// (one inside a later statement's period, with no matching statement row, does not).
export function manualList(transactions, countedIds) {
  return transactions
    .filter((tx) => tx?.source === 'manual' && tx.receivedAt && Number.isFinite(tx.amountPaise))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    .slice(0, 40)
    .map((tx) => ({ id: tx.id, merchant: tx.merchant, kind: tx.kind, amountPaise: tx.amountPaise, receivedAt: tx.receivedAt, bank: bankOf(tx), accountHint: tx.accountHint ?? null, card: Boolean(tx.card), counted: countedIds.has(tx.id) }));
}
