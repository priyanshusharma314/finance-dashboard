import { isAuthenticated } from '../lib/auth.js';
import { clearOverride, setHolding } from '../lib/demat.js';
import { loadIntl } from '../lib/intl.js';
import { clearFunds, currentPortfolio } from '../lib/portfolio.js';
import { buildScan } from '../lib/scan.js';
import { buildTax } from '../lib/tax.js';
import { amfiIndex, fetchLatestBhavcopy, findListing, ISIN } from '../lib/prices.js';

// GET     current portfolio value (refreshes stale prices first)
//         ?scan=1  the mutual fund scan: growth vs invested and vs an index, each fund vs its benchmark,
//         allocation by asset class and market cap (lib/scan.js)
//         ?tax=1   the tax view of your funds: long/short-term gains, gains booked this financial year,
//         the yearly tax-free limit on long-term equity gains, ELSS lock-ins (lib/tax.js)
//         ?intl=1  which international funds are open for lumpsum and SIP purchases today (lib/intl.js)
// POST    { symbol, quantity, avgPrice? }  set a holding's units (and optionally its buy price).
//         For holdings your CDSL emails don't fully cover; later CDSL transactions still apply on top.
// DELETE  ?holding=<ISIN> undoes a manual edit; ?funds=all removes the uploaded CAS funds.
// Demat holdings arrive automatically via /api/ingest/cdsl; CAS funds via /api/cas.

function readNumber(value, { min, max }) {
  if (value === '' || value === null || value === undefined) return undefined;
  const number = typeof value === 'number' ? value : Number(String(value).replace(/[,\s₹]/g, ''));
  return Number.isFinite(number) && number >= min && number <= max ? number : NaN;
}

async function resolve(query) {
  if (ISIN.test(query) && query.startsWith('INF')) {
    const fund = (await amfiIndex()).byIsin.get(query);
    if (fund) return { isin: query, name: fund.name };
  }
  const listing = findListing(await fetchLatestBhavcopy(), query);
  if (listing) return { isin: listing.isin, name: listing.name };
  return ISIN.test(query) ? { isin: query, name: query } : null;
}

async function saveHolding(request, response) {
  if (!String(request.headers['content-type'] ?? '').includes('application/json')) return response.status(415).json({ error: 'Send JSON.' });
  const body = typeof request.body === 'string' ? JSON.parse(request.body || '{}') : request.body ?? {};
  const symbol = String(body.symbol ?? '').trim().toUpperCase();
  const quantity = readNumber(body.quantity, { min: 0, max: 1e8 });
  const avgPrice = readNumber(body.avgPrice, { min: 0, max: 1e7 });
  if (!/^[A-Z0-9&.\-]{1,20}$/.test(symbol)) return response.status(400).json({ error: 'Enter a ticker like RELIANCE, or an ISIN.' });
  if (quantity === undefined || Number.isNaN(quantity)) return response.status(400).json({ error: 'Enter how many units or shares you hold.' });
  if (Number.isNaN(avgPrice)) return response.status(400).json({ error: 'Average price must be a number in rupees.' });

  let found;
  try {
    found = await resolve(symbol);
  } catch {
    return response.status(502).json({ error: "Couldn't reach AMFI/BSE/NSE to look that up. Try again in a bit." });
  }
  if (!found) return response.status(422).json({ error: `${symbol} isn't a fund ISIN or in today's BSE/NSE price list. Check the ticker, or use the ISIN.` });

  await setHolding({ isin: found.isin, name: found.name, quantity, avgPricePaise: avgPrice === undefined ? null : Math.round(avgPrice * 100) });
  return response.status(201).json({ ok: true, isin: found.isin, name: found.name });
}

async function remove(request, response) {
  const params = new URL(request.url, 'http://local').searchParams;
  if (params.get('funds') === 'all') {
    await clearFunds();
    return response.status(200).json({ ok: true });
  }
  const isin = String(params.get('holding') ?? '').toUpperCase();
  if (!ISIN.test(isin)) return response.status(400).json({ error: 'Say which holding to reset.' });
  await clearOverride(isin);
  return response.status(200).json({ ok: true });
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (!isAuthenticated(request)) return response.status(401).json({ error: 'Sign in required' });
  try {
    if (request.method === 'GET') {
      const params = new URL(request.url, 'http://local').searchParams;
      if (params.get('scan') === '1') return response.status(200).json(await buildScan());
      if (params.get('tax') === '1') return response.status(200).json(await buildTax());
      if (params.get('intl') === '1') return response.status(200).json(await loadIntl());
      return response.status(200).json(await currentPortfolio());
    }
    if (request.method === 'POST') return await saveHolding(request, response);
    if (request.method === 'DELETE') return await remove(request, response);
    return response.status(405).json({ error: 'Method not allowed' });
  } catch {
    return response.status(500).json({ error: 'Could not load your portfolio.' });
  }
}
