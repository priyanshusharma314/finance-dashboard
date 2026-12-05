/** Server-only daily delivery worker. Set RESEND_API_KEY, DIGEST_TO, DIGEST_FROM as secrets. */
import { dailyDigestHtml } from './email-template.mjs';
const s = { netWorth:'₹24,86,420', cash:'₹3,42,800', cardBalance:'₹2,29,900', cardDue:'₹48,250 due in 6 days', mfValue:'₹21,96,800', mfChange:'+1.8% today', spend:'₹48,620', budget:'₹75,000' };
for (const key of ['RESEND_API_KEY','DIGEST_TO','DIGEST_FROM']) if (!process.env[key]) throw new Error(`Missing ${key}`);
const r = await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({from:process.env.DIGEST_FROM,to:[process.env.DIGEST_TO],subject:`Dhan Daily — ${s.netWorth} net worth`,html:dailyDigestHtml(s)})});
if(!r.ok) throw new Error(await r.text());
