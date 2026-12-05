async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('Storage is not configured.');
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error('Storage request failed.');
  return response.json();
}

const money = (paise) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(paise / 100);

export default async function handler(request, response) {
  if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error: 'Unauthorised' });
  try {
    const rows = (await redis(['LRANGE', 'dhan:transactions', '0', '999'])).result ?? [];
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const transactions = rows.map(JSON.parse).filter((tx) => tx.receivedAt.startsWith(month));
    const spending = transactions.filter((tx) => tx.kind === 'debit').reduce((sum, tx) => sum + tx.amountPaise, 0);
    const credits = transactions.filter((tx) => tx.kind === 'credit').reduce((sum, tx) => sum + tx.amountPaise, 0);
    const html = `<main style="max-width:600px;margin:auto;padding:32px;background:#191918;color:#e6e3db;font-family:Arial"><p style="color:#e7ca57;font:700 12px monospace">DHAN KIT · DAILY DIGEST</p><h1>YOUR MONEY,<br/>IN ONE GLANCE.</h1><section style="border:3px solid #e6e3db;padding:20px"><p>This month</p><h2>Spent ${money(spending)}</h2><p>Credits ${money(credits)} · ${transactions.length} captured transactions</p></section><p style="color:#b9b5ac">SMS-derived figures are estimates and exclude transactions without an alert.</p></main>`;
    const mail = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.DIGEST_FROM, to: [process.env.DIGEST_TO], subject: `Dhan Daily — spent ${money(spending)} this month`, html }) });
    if (!mail.ok) throw new Error('Email delivery failed.');
    return response.status(200).json({ ok: true, transactions: transactions.length });
  } catch (error) { return response.status(500).json({ error: error.message || 'Daily digest failed.' }); }
}
