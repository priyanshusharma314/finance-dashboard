import { loadSummary } from '../lib/statements.js';
import { currentPortfolio } from '../lib/portfolio.js';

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
    const { totals, monthLabel, statements } = await loadSummary();
    // A portfolio problem (price source down, etc.) must never stop the spending email.
    const portfolio = await currentPortfolio({ force: true }).catch(() => null);
    const html = `<main style="max-width:600px;margin:auto;padding:32px;background:#191918;color:#e6e3db;font-family:Arial"><p style="color:#e7ca57;font:700 12px monospace">DHAN KIT · DAILY DIGEST</p><h1>YOUR MONEY,<br/>IN ONE GLANCE.</h1><section style="border:3px solid #e6e3db;padding:20px"><p>${monthLabel}</p><h2>Spent ${money(totals.spentPaise)}</h2>${totals.cardSpentPaise ? `<p>Bank accounts ${money(totals.bankSpentPaise)} · Credit cards ${money(totals.cardSpentPaise)}</p>` : ''}<p>Credits ${money(totals.receivedPaise)} · ${totals.count} captured transactions</p></section>${portfolioSection(portfolio)}${statementSection(statements)}<p style="color:#b9b5ac">Figures come from bank SMS; months covered by a bank statement use the statement. Portfolio values use the latest AMFI NAVs and exchange closing prices.</p></main>`;
    const subject = `Dhan Daily — spent ${money(totals.spentPaise)} this month${portfolio?.hasHoldings ? ` · portfolio ${money(portfolio.totals.valuePaise)}` : ''}`;
    const mail = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.DIGEST_FROM, to: [process.env.DIGEST_TO], subject, html }) });
    if (!mail.ok) throw new Error('Email delivery failed.');
    return response.status(200).json({ ok: true, transactions: totals.count, portfolio: Boolean(portfolio?.hasHoldings) });
  } catch (error) { return response.status(500).json({ error: error.message || 'Daily digest failed.' }); }
}
