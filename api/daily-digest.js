import { loadSummary } from '../lib/statements.js';
import { currentPortfolio } from '../lib/portfolio.js';
import { monthlyRecap } from '../lib/recap.js';
import { netWorthOf } from '../lib/networth.js';
import { saveNetWorth } from '../lib/wealth.js';

const money = (paise) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(paise / 100);
const signed = (paise) => `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${money(Math.abs(paise))}`;
const colour = (paise) => (paise > 0 ? '#72d09d' : paise < 0 ? '#ed8c78' : '#e6e3db');
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function portfolioSection(p) {
  if (!p?.hasHoldings) return '';
  const { totals } = p;
  const lines = [];
  if (totals.dayChangePaise !== null) lines.push(`<span style="color:${colour(totals.dayChangePaise)}">${signed(totals.dayChangePaise)}</span> on the latest trading day`);
  if (totals.gainPct !== null) lines.push(`<span style="color:${colour(totals.gainPaise)}">${signed(totals.gainPaise)} (${(totals.gainPct * 100).toFixed(1)}%)</span> overall`);
  const movers = p.holdings.filter((h) => h.dayChangePaise).sort((a, b) => Math.abs(b.dayChangePaise) - Math.abs(a.dayChangePaise)).slice(0, 3)
    .map((h) => `<li>${esc(h.kind === 'stock' ? h.detail : h.name)}: <span style="color:${colour(h.dayChangePaise)}">${signed(h.dayChangePaise)}</span></li>`).join('');
  return `<section style="border:3px solid #e6e3db;padding:20px;margin-top:16px"><p>PORTFOLIO</p><h2>${money(totals.valuePaise)}</h2><p>${lines.join(' · ') || 'Day change appears after the next price update.'}</p>${movers ? `<ul style="padding-left:18px;color:#b9b5ac">${movers}</ul>` : ''}</section>`;
}

// On the 1st: last month's total, its biggest category changes, and (with a Gemini key) a short
// written recap of those figures.
function recapSection(r) {
  if (!r) return '';
  const change = (now, before) => (before ? `${now >= before ? '+' : '−'}${Math.round(Math.abs(now / before - 1) * 100)}%` : 'new');
  const moved = [...r.rows].sort((a, b) => Math.abs(b.paise - b.prevPaise) - Math.abs(a.paise - a.prevPaise)).slice(0, 4)
    .map((c) => `<li>${esc(c.label)}: ${money(c.paise)} <span style="color:#b9b5ac">(${money(c.prevPaise)} the month before, ${change(c.paise, c.prevPaise)})</span></li>`).join('');
  return `<section style="border:3px solid #e6e3db;padding:20px;margin-top:16px"><p>${esc(r.label.toUpperCase())} · RECAP</p><h2>Spent ${money(r.totalPaise)}</h2><p style="color:#b9b5ac">${r.prevPaise ? `${change(r.totalPaise, r.prevPaise)} on the month before (${money(r.prevPaise)})` : 'First full month on record'}</p>${r.text ? `<p>${esc(r.text)}</p>` : ''}${moved ? `<ul style="padding-left:18px">${moved}</ul>` : ''}</section>`;
}

// Alerts from the last day: new repeating charges, price rises, double charges, unusually big payments.
const CADENCE = { monthly: 'monthly', quarterly: 'quarterly', yearly: 'yearly' };
const istDate = (iso) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
function alertLine(a) {
  const where = `${a.tx.bank}${a.tx.accountHint ? ` ••${a.tx.accountHint}` : ''}`;
  if (a.type === 'new') return `New ${CADENCE[a.cadence]} charge: <b>${esc(a.tx.merchant)}</b> ${money(a.tx.amountPaise)} on ${esc(where)}, first on ${esc(istDate(a.firstAt))}`;
  if (a.type === 'price') return `<b>${esc(a.tx.merchant)}</b> went up from ${money(a.fromPaise)} to ${money(a.toPaise)} (+${Math.round((a.toPaise / a.fromPaise - 1) * 100)}%)`;
  if (a.type === 'duplicate') return `Charged twice? <b>${esc(a.tx.merchant)}</b> ${money(a.tx.amountPaise)} on ${esc(where)}, twice within minutes`;
  return `Bigger than usual: <b>${esc(a.tx.merchant)}</b> ${money(a.tx.amountPaise)}, usually about ${money(a.usualPaise)}`;
}
function alertSection(watch, now = Date.now()) {
  const fresh = (watch?.alerts ?? []).filter((a) => now - Date.parse(a.at) <= 24 * 3600 * 1000);
  if (!fresh.length) return '';
  return `<section style="border:3px solid #e7ca57;padding:20px;margin-top:16px"><p>WORTH A LOOK</p><ul style="padding-left:18px">${fresh.map((a) => `<li style="margin-bottom:6px">${alertLine(a)}</li>`).join('')}</ul><p style="color:#b9b5ac">Hide any of these on the dashboard.</p></section>`;
}

// One line per account for its latest statement, only when SMS and the statement disagree.
function statementSection(checks = []) {
  const latest = new Map();
  for (const c of checks) if (!latest.has(`${c.bank}:${c.accountHint}`)) latest.set(`${c.bank}:${c.accountHint}`, c);
  const lines = [...latest.values()].filter((c) => c.differences).map((c) => {
    const parts = [];
    if (c.missing.length) parts.push(`${c.missing.length} on the statement with no SMS`);
    if (c.extra.length) parts.push(`${c.extra.length} SMS not on the statement`);
    if (c.balanceDiffs.length) parts.push(`${c.balanceDiffs.length} balance mismatch${c.balanceDiffs.length === 1 ? '' : 'es'}`);
    return `<li>${esc(c.bank)} ••${esc(c.accountHint)}, statement to ${esc(c.periodTo)}: ${parts.join(', ')}</li>`;
  }).join('');
  return lines ? `<section style="border:3px solid #e6e3db;padding:20px;margin-top:16px"><p>SMS VS BANK STATEMENTS</p><ul style="padding-left:18px;color:#b9b5ac">${lines}</ul><p style="color:#b9b5ac">Details on the dashboard.</p></section>` : '';
}

export default async function handler(request, response) {
  if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error: 'Unauthorised' });
  try {
    const summary = await loadSummary();
    const { totals, monthLabel, statements } = summary;
    // The recap goes out on the 1st (IST), or on any day with ?recap=1.
    const istDay = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCDate();
    const wantRecap = istDay === 1 || new URL(request.url ?? '/', 'http://local').searchParams.get('recap') === '1';
    const recap = wantRecap ? await monthlyRecap(summary).catch(() => null) : null;
    // A portfolio problem (price source down, etc.) must never stop the spending email.
    const portfolio = await currentPortfolio({ force: true }).catch(() => null);
    // One net worth snapshot a day, for the monthly trend on the dashboard.
    try {
      const worth = netWorthOf(summary, portfolio?.hasHoldings ? portfolio.totals.valuePaise : null);
      await saveNetWorth({ totalPaise: worth.totalPaise, assetsPaise: worth.assetsPaise, owedPaise: worth.owedPaise, ...worth.assets, ...worth.owed });
    } catch (error) { console.error('Net worth snapshot failed:', error.message); }
    const html = `<main style="max-width:600px;margin:auto;padding:32px;background:#191918;color:#e6e3db;font-family:Arial"><p style="color:#e7ca57;font:700 12px monospace">KOSH · DAILY DIGEST</p><h1>YOUR MONEY,<br/>IN ONE GLANCE.</h1><section style="border:3px solid #e6e3db;padding:20px"><p>${monthLabel}</p><h2>Spent ${money(totals.spentPaise)}</h2>${totals.cardSpentPaise ? `<p>Bank accounts ${money(totals.bankSpentPaise)} · Credit cards ${money(totals.cardSpentPaise)}</p>` : ''}<p>Credits ${money(totals.receivedPaise)} · ${totals.count} captured transactions</p></section>${alertSection(summary.watch)}${recapSection(recap)}${portfolioSection(portfolio)}${statementSection(statements)}<p style="color:#b9b5ac">Figures come from bank SMS; months covered by a bank statement use the statement. Portfolio values use the latest AMFI NAVs and exchange closing prices.</p></main>`;
    const subject = `Kosh — spent ${money(totals.spentPaise)} this month${portfolio?.hasHoldings ? ` · portfolio ${money(portfolio.totals.valuePaise)}` : ''}`;
    const mail = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.DIGEST_FROM, to: [process.env.DIGEST_TO], subject, html }) });
    if (!mail.ok) throw new Error('Email delivery failed.');
    return response.status(200).json({ ok: true, transactions: totals.count, portfolio: Boolean(portfolio?.hasHoldings) });
  } catch (error) { return response.status(500).json({ error: error.message || 'Daily digest failed.' }); }
}
