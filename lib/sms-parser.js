import crypto from 'node:crypto';

// Parses ICICI and HDFC transaction alert SMS into a minimised record.
// The raw SMS is never returned or stored: it can hold more than the dashboard needs.

const banks = [
  { id: 'ICICI', pattern: /\bICICI\b/i },
  { id: 'HDFC', pattern: /\bHDFC\s+Bank\b/i }
];

const forbidden = /\b(otp|one[- ]?time password|password|cvv|pin|login|verification code)\b/i;
const amountPattern = /(?:₹|\b(?:inr|rs\.?)\s*)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i;
const balancePattern = /\b(?:avl|available)\s*bal(?:ance)?\s*(?:is)?\s*[:-]?\s*(?:₹|inr|rs\.?)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i;
const accountPattern = /(?:a\/c|acct|account|bank)\s*(?:no\.?\s*)?[x*]*\s*(\d{3,6})\b/i;

// Where a counterparty name ends: a keyword, a date, a bracket or sentence punctuation.
const nameEnd = String.raw`(?=\s+(?:on|ref|upi|umrn|avl|bal)\b|\s+\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\s*[.;(]|$)`;
const merchantPatterns = [
  /;\s*([^.;]+?)\s+credited\b/i,                       // ICICI: "debited for Rs 500; ZOMATO credited."
  /\bInfo[:\s]+([^.;]+)/i,                             // "Info: ACH D- GROWW INVEST TECH PR-XXXX." / "Info NEFT-..-ACME"
  new RegExp(String.raw`\bto\s+([^.;(]+?)${nameEnd}`, 'i'),   // HDFC: "Sent Rs.45.00 From ... To SALLUMIA TEA WORLD On 05/12/26"
  new RegExp(String.raw`\bfrom\s+([^.;(]+?)${nameEnd}`, 'i'), // "credited ... from VPA *89-1@okicici (UPI ...)"
  new RegExp(String.raw`\b(?:at|towards)\s+([^.;(]+?)${nameEnd}`, 'i')
];
// Captures that name the user's own account rather than the other party ("ICICI Bank Credit Card"
// as the payee is a card bill payment, so it is kept).
// HDFC NetBanking to a PPF or Sukanya account: "Rs. 500 transferred to your PPF/SSY A/c No. XX1234 via
// HDFC Bank Online Banking". The A/c named is the PPF account, not the bank account the money left.
const savingsTransfer = /\btransferred\s+to\s+your\s+(PPF(?:\/SSY)?|SSY)\s+A\/c\s*(?:No\.?\s*)?[X*]*(\d{3,6})\b/i;
const notAMerchant = /^(?:your\s+)?(?:(?:hdfc|icici)\s+bank(?!\s+credit\s*card)|a\/?c|acct|account|card)\b/i;

function cleanMerchant(name) {
  return name
    .replace(/^ACH\s*[DC]-\s*/i, '')
    .replace(/\s+PR-\w+$/i, '')
    .replace(/^VPA\s+/i, '')
    .trim()
    .slice(0, 80);
}

function findMerchant(message) {
  for (const pattern of merchantPatterns) {
    const name = message.match(pattern)?.[1]?.trim();
    if (name && !notAMerchant.test(name)) return cleanMerchant(name);
  }
  return null;
}

function detectBank(message) {
  // The first bank named is the account holder's bank; later mentions are usually the other party
  // (e.g. "credited to HDFC Bank ... from VPA x@okicici" — "okicici" also fails \b, by design).
  let best = null;
  for (const bank of banks) {
    const index = message.search(bank.pattern);
    if (index >= 0 && (best === null || index < best.index)) best = { id: bank.id, index };
  }
  return best?.id ?? null;
}

// "Rs.2000 withdrawn from HDFC Bank Card x1234 at ATM ...": cash taken out with the debit card.
const atmWithdrawal = (message) => /\bwithdrawn\b/i.test(message) && /\bATM\b/i.test(message);

function detectDirection(message) {
  // "deducted ... UMRN" (HDFC mandate notice) is deliberately absent: every one seen so far repeats
  // an "INR X debited ... Info: ACH D-" alert for the same money, so counting it would double spending.
  if (/\bdebited\b/i.test(message) || savingsTransfer.test(message) || /^(?:upi mandate:\s*)?sent\b/i.test(message) || atmWithdrawal(message)) return 'debit';
  if (/\bcredited\b/i.test(message)) return 'credit';
  return null;
}

const toPaise = (text) => Math.round(Number(text.replace(/,/g, '')) * 100);

export function parseBankAlert(rawMessage, now = new Date()) {
  const message = rawMessage.replace(/\s+/g, ' ').trim();
  const bank = detectBank(message);
  if (!bank) throw new Error('Not a supported bank message.');
  if (forbidden.test(message)) throw new Error('Sensitive or non-transaction message rejected.');
  // A credit card's own alert (not a bank account): card spends come from the card's email alerts,
  // so taking the SMS too would count them twice. A bank debit that pays a card bill names an account.
  if (/\b(?:credit\s*card|bank\s*card)\s*(?:no\.?\s*)?[X*]+\d{4}\b/i.test(message) && !/\b(?:a\/c|acct|account)\b/i.test(message) && !atmWithdrawal(message)) {
    throw new Error('Credit card alerts are read from email, not SMS.');
  }

  const kind = detectDirection(message);
  const amountMatch = message.match(amountPattern);
  if (!kind || !amountMatch) throw new Error('Unrecognised transaction alert.');

  const amountPaise = toPaise(amountMatch[1]);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw new Error('Invalid transaction amount.');

  const balanceMatch = message.match(balancePattern);
  const savings = message.match(savingsTransfer);
  return {
    id: crypto.createHash('sha256').update(message).digest('hex'),
    source: `${bank.toLowerCase()}-sms`,
    bank,
    kind,
    amountPaise,
    balancePaise: balanceMatch ? toPaise(balanceMatch[1]) : null,
    accountHint: savings ? null : message.match(accountPattern)?.[1]?.slice(-4) ?? null,
    merchant: savings ? `${savings[1].toUpperCase()} A/c ••${savings[2].slice(-4)}` : atmWithdrawal(message) ? 'ATM withdrawal' : findMerchant(message) ?? `${bank} transaction`,
    receivedAt: now.toISOString()
  };
}
