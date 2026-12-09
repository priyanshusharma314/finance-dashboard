import crypto from 'node:crypto';
import { CATEGORY_IDS } from './categories.js';
import { redis, loadTransactions } from './redis.js';
import { bankOf } from './summary.js';

// Payments added by hand from the dashboard: cash, or one whose SMS or card alert never arrived.
// They sit in the same list as the SMS ones (dhan:transactions) with source "manual", so every total,
// chart and answer counts them the same way. Each can be removed again by its id.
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

// The account named must be one Kosh already knows (from an SMS, a card alert or a statement).
async function resolveAccount(account, kind, date) {
  if (account === undefined || account === null || account === 'cash') return { bank: 'Cash', accountHint: null };
  const bank = String(account.bank ?? '').trim();
  const accountHint = account.accountHint === null || account.accountHint === undefined ? null : String(account.accountHint);
  const card = account.card === true;
  if (!bank || bank.length > 30 || (accountHint !== null && !/^\d{3,6}$/.test(accountHint))) return { error: 'Pick where it was paid from.' };
  if (card && kind === 'credit') return { error: 'For money received, pick a bank account or cash.' };

  const [transactions, flat] = await Promise.all([loadTransactions(), redis(['HGETALL', STATEMENTS_KEY])]);
  const statements = [];
  for (let i = 1; i < (flat.result ?? []).length; i += 2) { try { statements.push(JSON.parse(flat.result[i])); } catch { /* skip a damaged entry */ } }
  const known = transactions.some((tx) => tx && bankOf(tx) === bank && Boolean(tx.card) === card) || (!card && statements.some((s) => s?.bank === bank));
  if (!known) return { error: 'Pick where it was paid from.' };

  const sameAccount = (s) => s?.bank === bank && s.accountHint && (!accountHint || String(s.accountHint).endsWith(accountHint) || accountHint.endsWith(String(s.accountHint)));
  if (!card && statements.some((s) => sameAccount(s) && s.periodFrom <= date && date <= s.periodTo)) {
    return { error: `Your ${bank} statement already covers that date, and Kosh counts that account from the statement. Add it as cash if it was cash.` };
  }
  return { bank, accountHint, ...(card ? { card: true } : {}) };
}

export async function addManual(body, now = new Date()) {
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

  const account = await resolveAccount(body.account, kind, date);
  if (account.error) return account;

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
    ...(category ? { pickedCategory: category } : {})
  };
  await redis(['LPUSH', LIST, JSON.stringify(transaction)]);
  await redis(['LTRIM', LIST, '0', '2999']);
  return { ok: true, message: 'Added the transaction.' };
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
