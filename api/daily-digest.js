import { loadTransactions } from '../lib/redis.js';
import { summarise } from '../lib/summary.js';

const money = (paise) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(paise / 100);

export default async function handler(request, response) {
  if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error: 'Unauthorised' });
  try {
    const { totals, monthLabel } = summarise(await loadTransactions());
    const html = `<main style="max-width:600px;margin:auto;padding:32px;background:#191918;color:#e6e3db;font-family:Arial"><p style="color:#e7ca57;font:700 12px monospace">DHAN KIT · DAILY DIGEST</p><h1>YOUR MONEY,<br/>IN ONE GLANCE.</h1><section style="border:3px solid #e6e3db;padding:20px"><p>${monthLabel}</p><h2>Spent ${money(totals.spentPaise)}</h2><p>Credits ${money(totals.receivedPaise)} · ${totals.count} captured transactions</p></section><p style="color:#b9b5ac">SMS-derived figures are estimates and exclude transactions without an alert.</p></main>`;
    const mail = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.DIGEST_FROM, to: [process.env.DIGEST_TO], subject: `Dhan Daily — spent ${money(totals.spentPaise)} this month`, html }) });
    if (!mail.ok) throw new Error('Email delivery failed.');
    return response.status(200).json({ ok: true, transactions: totals.count });
  } catch (error) { return response.status(500).json({ error: error.message || 'Daily digest failed.' }); }
}
