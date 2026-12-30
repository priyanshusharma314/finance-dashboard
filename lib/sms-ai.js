import crypto from 'node:crypto';
import { askGemini } from './gemini.js';

// A fallback for bank SMS the regular parser can't read (a new wording, another bank). Gemini reads
// the message with account numbers, references and phone numbers masked out; what it returns is
// only kept if the amount is one actually written in the SMS. Records are marked aiRead so the
// dashboard can show them as read by AI.

const amountPattern = /(?:₹|\b(?:inr|rs\.?)\s*)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/gi;
const accountPattern = /(?:a\/c|acct|account|bank)\s*(?:no\.?\s*)?[x*]*\s*(\d{3,6})\b/i;
const forbidden = /\b(otp|one[- ]?time password|password|cvv|pin|login|verification code)\b/i;
const moneyWords = /\b(debited|credited|spent|sent|paid|received|withdrawn|deposited|transferred|purchase|txn|transaction|debit|credit)\b/i;
const bankWords = /\b(a\/c|acct|account|bank|upi|neft|imps|rtgs|avl|available bal(?:ance)?)\b/i; // a shop's own "order paid" SMS has none
const promo = /\b(offer|pre-?approved|apply|eligible|win|won|voucher|coupon|discount|cashback|reward|upgrade|click|kyc|insurance cover|loan of|limit (?:increase|enhance))\b/i;

// A prepaid wallet (a ticketing app's wallet, Paytm or Amazon Pay balance, FASTag, a metro card) is not
// a bank account: its top-up SMS would become a made-up account with your own money counted as income.
// The bank's own alert already records the payment that filled it.
const walletWord = /\b(?:[A-Za-z]{1,12}[\s-]?)?wallet\b|\bfas\s?tag\b|\bgift\s?card\b|\b(?:metro|smart|transit|travel)\s?card\b/i;
const accountWord = /\b(?:a\/c|acct|account)\b/i;
export const isWalletName = (name) => /wallet|fas\s?tag|gift\s?card/i.test(String(name ?? ''));

const toPaise = (text) => Math.round(Number(String(text).replace(/,/g, '')) * 100);
const amountsIn = (message) => [...message.matchAll(amountPattern)].map((m) => toPaise(m[1])).filter((p) => Number.isSafeInteger(p) && p > 0);

export function looksLikeTransaction(message) {
  return !forbidden.test(message) && !promo.test(message) && moneyWords.test(message) && bankWords.test(message) && amountsIn(message).length > 0;
}

// Amounts stay; every other run of 4+ digits (account and card numbers, references, phone numbers,
// UPI ids made of numbers) becomes "#".
export function maskMessage(message) {
  const kept = [];
  const protectedText = message.replace(amountPattern, (match) => { kept.push(match); return `\u0000${kept.length - 1}\u0000`; });
  return protectedText
    .replace(/[Xx*]+\d+/g, 'XX#')
    .replace(/\d{4,}/g, '#')
    .replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

const SCHEMA = {
  type: 'object',
  properties: {
    is_transaction: { type: 'boolean' },
    kind: { type: 'string', enum: ['debit', 'credit'] },
    amount: { type: 'string' },
    balance: { type: 'string' },
    merchant: { type: 'string' },
    bank: { type: 'string' },
    is_credit_card: { type: 'boolean' },
    is_wallet: { type: 'boolean' }
  },
  required: ['is_transaction', 'kind', 'amount', 'balance', 'merchant', 'bank', 'is_credit_card', 'is_wallet']
};

const SYSTEM = `You read one SMS from an Indian bank. Digits that could identify an account are masked with #.
- is_transaction: true only if money actually moved into or out of the person's account (not a promotion, reminder, due-date notice, failed or declined payment, or a request to pay).
- kind: "debit" if money left the account, "credit" if it came in.
- amount: the transaction amount exactly as written in the SMS, digits only with commas/decimals as written (e.g. "1,250.00").
- balance: the available balance as written, or "" if none.
- merchant: who was paid or who paid, as written (shop, company or person name; a UPI id if that is all there is); "" if none.
- bank: the bank's short name (e.g. "SBI", "Axis", "Kotak").
- is_credit_card: true if this is a credit card transaction rather than a bank account.
- is_wallet: true if the SMS is from a prepaid wallet, gift card, FASTag, transit card or an app's own balance (a top-up, recharge or spend of that balance) rather than from a bank about a bank account. A bank's alert for a payment from a bank account to a wallet is false.`;

// Returns a transaction record, or throws with a reason.
export async function readWithAi(rawMessage, now = new Date()) {
  const message = rawMessage.replace(/\s+/g, ' ').trim();
  if (!looksLikeTransaction(message)) throw new Error('Unrecognised transaction alert.');
  // A credit card's own SMS ("… on RBL Bank credit card (1234) …") is turned away without asking:
  // card spends come from the card's email alerts, and taking the SMS too would count them twice.
  if (/\bcredit\s*card\b\s*(?:no\.?\s*|ending\s*(?:with\s*|in\s*)?)?[(Xx*\s]*\d{4}\b/i.test(message) && !/\b(?:a\/c|acct|account)\b/i.test(message)) {
    throw new Error('Credit card alerts are read from email, not SMS.');
  }
  // A wallet's own SMS, with no bank account in it, is turned away the same way.
  if (walletWord.test(message) && !accountWord.test(message)) throw new Error('Wallet alerts are not bank transactions.');
  const { data, error } = await askGemini({ system: SYSTEM, input: maskMessage(message), schema: SCHEMA, maxTokens: 600, thinking: 'low', timeoutMs: 20_000 });
  if (error) throw new Error(error === 'off' ? 'Unrecognised transaction alert.' : `Unrecognised transaction alert (AI ${error}).`);
  if (!data?.is_transaction) throw new Error('Not a transaction message.');
  if (data.is_credit_card) throw new Error('Credit card alerts are read from email, not SMS.');
  const amounts = amountsIn(message);
  const amountPaise = toPaise(String(data.amount ?? '').replace(/[^0-9.,]/g, ''));
  if (!['debit', 'credit'].includes(data.kind) || !amounts.includes(amountPaise)) throw new Error('Unrecognised transaction alert (amount not in the message).');
  const balancePaise = data.balance ? toPaise(String(data.balance).replace(/[^0-9.,]/g, '')) : null;
  const bank = String(data.bank ?? '').replace(/[^A-Za-z ]/g, '').trim().slice(0, 20) || 'Bank';
  if (data.is_wallet || isWalletName(bank)) throw new Error('Wallet alerts are not bank transactions.');
  const merchant = String(data.merchant ?? '').replace(/[#\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    id: crypto.createHash('sha256').update(message).digest('hex'),
    source: 'ai-sms',
    aiRead: true,
    bank,
    kind: data.kind,
    amountPaise,
    balancePaise: balancePaise !== null && amounts.includes(balancePaise) && balancePaise !== amountPaise ? balancePaise : null,
    accountHint: message.match(accountPattern)?.[1]?.slice(-4) ?? null,
    merchant: merchant || `${bank} transaction`,
    receivedAt: now.toISOString()
  };
}
