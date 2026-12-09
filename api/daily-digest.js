import { loadCategorisedRows, loadSummary } from '../lib/statements.js';
import { currentPortfolio } from '../lib/portfolio.js';
import { emailSubject, renderEmail } from '../lib/email.js';
import { monthlyRecap } from '../lib/recap.js';
import { loadYearReview } from '../lib/review.js';
import { netWorthOf } from '../lib/networth.js';
import { saveNetWorth } from '../lib/wealth.js';
import { intlNewsForEmail, loadIntl } from '../lib/intl.js';
import { sendWeekly, weeklyText } from '../lib/weekly.js';

export default async function handler(request, response) {
  if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error: 'Unauthorised' });
  try {
    const summary = await loadSummary();
    const query = new URL(request.url ?? '/', 'http://local').searchParams;
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
    // ?preview=1 returns the email as a page instead of sending it (and saves no snapshot).
    const preview = query.get('preview') === '1';
    // The weekly WhatsApp summary (lib/weekly.js): ?weekly=preview returns its text and sends nothing.
    if (query.get('weekly') === 'preview') return response.status(200).json({ weekly: weeklyText(await loadCategorisedRows(), now) });
    // The recap goes out on the 1st (IST), the year in review on 1 April; either on any day with ?recap=1 / ?review=1.
    const wantRecap = ist.getUTCDate() === 1 || query.get('recap') === '1';
    const wantReview = (ist.getUTCDate() === 1 && ist.getUTCMonth() === 3) || query.get('review') === '1';
    // The day's check of which international funds are open (lib/intl.js) runs alongside; a preview only reads the last one.
    const intlCheck = loadIntl({ force: !preview, now: now.getTime() }).catch(() => null);
    const [recap, review] = await Promise.all([
      wantRecap ? monthlyRecap(summary).catch(() => null) : null,
      wantReview ? loadYearReview({ now }).then((r) => r.review).catch(() => null) : null
    ]);
    // A portfolio problem (price source down, etc.) must never stop the spending email.
    const portfolio = await currentPortfolio({ force: !preview }).catch(() => null);
    let worth = null;
    try {
      worth = netWorthOf(summary, portfolio?.hasHoldings ? portfolio.totals.valuePaise : null);
      // One net worth snapshot a day, for the line behind the dashboard's net worth.
      if (!preview) await saveNetWorth({ totalPaise: worth.totalPaise, assetsPaise: worth.assetsPaise, owedPaise: worth.owedPaise, ...worth.assets, ...worth.owed });
    } catch (error) { console.error('Net worth snapshot failed:', error.message); }
    // Monday's run also sends last week's summary on WhatsApp (any day with ?weekly=1). It must never stop the email.
    let weekly = null;
    if (!preview) {
      try { weekly = await sendWeekly(await loadCategorisedRows(), { now, force: query.get('weekly') === '1' }); } catch (error) { console.error('Weekly summary failed:', error.message); }
    }
    const host = request.headers['x-forwarded-host'] ?? request.headers.host;
    const origin = process.env.KOSH_URL || (host ? `https://${host}` : '');
    // Funds that opened or closed since the last email. The email never waits more than a few seconds for this.
    const intlView = await Promise.race([intlCheck, new Promise((resolve) => setTimeout(resolve, 9000, null))]);
    const intl = await intlNewsForEmail(intlView, { now: now.getTime() }).catch(() => ({ news: [], sent: async () => {} }));
    const html = renderEmail({ summary, portfolio, worth, recap, review, intl: intl.news, origin, now });
    if (preview) {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self' data:");
      return response.status(200).send(html);
    }
    const subject = emailSubject(summary, portfolio);
    const mail = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.DIGEST_FROM, to: [process.env.DIGEST_TO], subject, html }) });
    if (!mail.ok) throw new Error('Email delivery failed.');
    if (intl.news.length) await intl.sent().catch(() => {});
    return response.status(200).json({ ok: true, transactions: summary.totals.count, portfolio: Boolean(portfolio?.hasHoldings), weekly });
  } catch (error) { return response.status(500).json({ error: error.message || 'Daily digest failed.' }); }
}
