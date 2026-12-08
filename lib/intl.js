import { amfiIndex, fetchLatestBhavcopy } from './prices.js';
import { redis } from './redis.js';
import { sendAlert } from './whatsapp.js';

// Which international mutual funds are taking new money today.
// Indian funds share an industry-wide limit on money held abroad, so fund houses switch lumpsum and
// SIP purchases off and on (often with a cap on each purchase) as room appears.
// Source: Kuvera's public fund data, no key needed. The fund list names every scheme; each scheme's
// details say whether lumpsum and SIP purchases are accepted and the largest amount taken. It is an
// unofficial feed of what one platform accepts, so the dashboard says to confirm before investing.
// Checked when the dashboard asks and the last check is over six hours old, and once a day by the
// digest cron. The day a fund opens or closes is remembered, so the list can say "opened 8 Dec".
// When a fund opens or closes, the WhatsApp bot says so (lib/whatsapp.js) and the next morning's email
// lists it. Funds you star are your watchlist: once you have one, alerts cover only those funds.
// Overseas ETFs can be bought on the exchange whatever the funds are doing, but often well above what
// their holdings are worth, so each ETF's closing price is shown against its NAV (AMFI and NSE/BSE,
// the sources lib/prices.js already uses).

const KEY = 'dhan:intl';
const WATCH_KEY = 'dhan:intl:watch'; // hash: fund code -> 1
const MAILED_KEY = 'dhan:intl:mailed'; // when the email last listed changes
export const FUND_CODE = /^[A-Z0-9]{2,16}-GR$/;
const FRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 30 * 60 * 1000;
const LIST_URL = 'https://api.kuvera.in/mf/api/v4/fund_schemes/list.json';
const detailsUrl = (codes) => `https://api.kuvera.in/mf/api/v5/fund_schemes/${encodeURIComponent(codes.join('|'))}.json`;
const HEADERS = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
const BATCH = 25;
const FEWEST = 20; // Fewer funds than this means the feed changed shape, not that funds vanished.
const NO_CAP_RUPEES = 5e8; // The feed writes "no limit" as a huge number.

// Funds that invest abroad sit in these groups and say so in their name.
const GROUPS = new Set(['Fund of Funds', 'Index Funds', 'Other Bond']);
const ABROAD = /\b(US|USA|Nasdaq|NASDAQ|S&P 500|NYSE|FANG|EQQQ|Global|World|Overseas|International|Off ?[Ss]hore|China|Hang Seng|Japan|Taiwan|Korea|Europe|European|Emerging|Developed|EAFE|Asia|Asian|Asean|ASEAN|Brazil|Strategic Metal)\b/;
const NOT_ABROAD = /\b(Domestic|Bonus)\b/;

const istDate = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

// One entry per fund: the direct growth plan stands for the scheme, since a purchase stop covers every plan.
export function pickCodes(list) {
  const codes = [];
  for (const groups of Object.values(list ?? {})) {
    for (const [group, houses] of Object.entries(groups ?? {})) {
      if (!GROUPS.has(group)) continue;
      for (const funds of Object.values(houses ?? {})) {
        for (const fund of funds ?? []) {
          const name = String(fund?.n ?? '');
          if (/-GR$/.test(String(fund?.c ?? '')) && name.includes('Growth Direct') && ABROAD.test(name) && !NOT_ABROAD.test(name)) codes.push(fund.c);
        }
      }
    }
  }
  return [...new Set(codes)];
}

export function regionOf(name, debt) {
  if (debt) return /\bUS\b/.test(name) ? 'US bonds' : 'Bonds abroad';
  if (/China|Hang Seng/.test(name)) return 'China';
  const country = /Japan|Taiwan|Brazil|Korea/.exec(name);
  if (country) return country[0];
  if (/Europe/.test(name)) return 'Europe';
  if (/Asia|Asean/i.test(name)) return 'Asia';
  if (/Emerging/.test(name)) return 'Emerging markets';
  if (/Developed/.test(name)) return 'Developed markets';
  if (/\bUS\b|Nasdaq|S&P 500|NYSE|FANG|EQQQ/i.test(name)) return 'US';
  return 'Global';
}

const paise = (value) => (Number(value) > 0 ? Math.round(Number(value) * 100) : null);
const capPaise = (value) => (Number(value) > 0 && Number(value) < NO_CAP_RUPEES ? Math.round(Number(value) * 100) : null);

export function fromDetail(detail) {
  const code = String(detail?.code ?? '');
  const name = String(detail?.short_name || detail?.name || '').trim();
  if (!code || !name) return null;
  const debt = detail.fund_type === 'Debt' || /Treasury|Debt|Bond/.test(name);
  const expense = Number(detail.expense_ratio);
  return {
    code,
    name,
    isin: /^IN[A-Z0-9]{10}$/.test(String(detail.ISIN ?? '')) ? detail.ISIN : null,
    house: String(detail.fund_name ?? '').replace(/\s*mutual fund\s*$/i, '').trim(),
    kind: debt ? 'debt' : 'equity',
    region: regionOf(name, debt),
    lump: detail.lump_available === 'Y',
    sip: detail.sip_available === 'Y',
    lumpMinPaise: paise(detail.lump_min),
    lumpMaxPaise: capPaise(detail.lump_max),
    sipMinPaise: paise(detail.sip_min),
    sipMaxPaise: capPaise(detail.sip_max),
    expensePct: expense > 0 ? expense : null
  };
}

const openness = (fund) => (fund.lump ? 1 : 0) + (fund.sip ? 2 : 0);

// Carries over the day a fund last opened or closed, and stamps today when it differs from last time.
export function withChanges(funds, previous, today, now = Date.now()) {
  const before = new Map(previous.map((f) => [f.code, f]));
  return funds.map((fund) => {
    const old = before.get(fund.code);
    if (!old) return { ...fund, change: null, changedOn: null, changedAt: null };
    if (openness(old) === openness(fund)) return { ...fund, change: old.change ?? null, changedOn: old.changedOn ?? null, changedAt: old.changedAt ?? null };
    return { ...fund, change: !openness(old) ? 'opened' : !openness(fund) ? 'closed' : 'changed', changedOn: today, changedAt: now };
  });
}

async function getJson(url) {
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`${new URL(url).host} ${response.status}`);
  return response.json();
}

async function fetchFunds(previous) {
  // The list is only needed to spot new funds; if it fails, re-check the ones already known.
  let codes = [];
  try { codes = pickCodes(await getJson(LIST_URL)); } catch { /* fall back below */ }
  if (codes.length < FEWEST && previous.length) codes = previous.map((f) => f.code);
  if (!codes.length) throw new Error('No fund list');
  const batches = [];
  for (let i = 0; i < codes.length; i += BATCH) batches.push(codes.slice(i, i + BATCH));
  const details = (await Promise.all(batches.map((batch) => getJson(detailsUrl(batch))))).flat();
  const funds = details.map(fromDetail).filter(Boolean);
  if (funds.length < Math.min(FEWEST, codes.length)) throw new Error('Unexpected fund details');
  return funds;
}

// --- Overseas ETFs ------------------------------------------------------------------------------

const ETF_ABROAD = /\b(US|Nasdaq|NASDAQ|S&P 500|NYSE|FANG|Hang Seng|EAFE|Global|World|China|Japan|Taiwan|Developed|Emerging)\b/;

// AMFI lists every ETF with its NAV; the ones that hold foreign shares are in the "investing overseas"
// group or say so in their name. The price is the latest exchange close, the NAV usually a day older.
export function pickEtfs(byIsin, quotes) {
  const seen = new Set();
  const etfs = [];
  for (const [isin, fund] of byIsin) {
    if (!fund.etf || seen.has(fund.code) || !(/overseas/i.test(fund.group ?? '') || ETF_ABROAD.test(fund.name))) continue;
    seen.add(fund.code);
    const quote = quotes.get(isin);
    if (!quote) continue;
    etfs.push({ isin, name: fund.name.replace(/\s*-\s*(?:Direct|Regular)\b.*$/i, ''), symbol: quote.symbol, region: regionOf(fund.name, false), close: quote.close, closeDate: quote.date, nav: fund.nav, navDate: fund.date, premiumPct: Math.round((quote.close / fund.nav - 1) * 10000) / 100 });
  }
  return etfs.sort((a, b) => a.name.localeCompare(b.name));
}

async function fetchEtfs(now) {
  const [{ byIsin }, quotes] = await Promise.all([amfiIndex(), fetchLatestBhavcopy(now, { prefer: 'nse' })]);
  return pickEtfs(byIsin, quotes);
}

// --- Watchlist ----------------------------------------------------------------------------------

async function loadWatch() {
  return new Set((await redis(['HKEYS', WATCH_KEY])).result ?? []);
}

export async function setIntlWatch({ code, on }) {
  if (!FUND_CODE.test(String(code ?? ''))) return { error: 'Say which fund.' };
  await redis(on ? ['HSET', WATCH_KEY, code, '1'] : ['HDEL', WATCH_KEY, code]);
  return { ok: true, watched: Boolean(on) };
}

// --- Alerts -------------------------------------------------------------------------------------

const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const way = (label, on, maxPaise) => (on ? `${label} ${maxPaise ? `up to ${rupee.format(maxPaise / 100)}` : 'open'}` : `${label} closed`);
// "lumpsum up to ₹25,000, SIP closed", or "closed to new money".
export const statusText = (fund) => (openness(fund) ? `${way('lumpsum', fund.lump, fund.lumpMaxPaise)}, ${way('SIP', fund.sip, fund.sipMaxPaise)}` : 'closed to new money');
const VERB = { opened: 'Opened', closed: 'Closed', changed: 'Changed' };
const ORDER = { opened: 0, changed: 1, closed: 2 };

// With a watchlist, alerts are about those funds only.
const worthTelling = (funds, watch) => funds.filter((f) => !watch.size || watch.has(f.code)).sort((a, b) => ORDER[a.change] - ORDER[b.change] || a.name.localeCompare(b.name));

export function alertText(funds) {
  const lines = funds.slice(0, 8).map((f) => `• ${VERB[f.change]}: ${f.name}${f.change === 'closed' ? '' : ` (${statusText(f)})`}`);
  if (funds.length > 8) lines.push(`…and ${funds.length - 8} more on the dashboard`);
  return ['*International funds*', ...lines, '_From Kuvera’s fund data. Confirm in your app before investing._'].join('\n');
}

// --- Stored state and the dashboard's view --------------------------------------------------------

async function loadState() {
  const raw = (await redis(['GET', KEY])).result;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

const rank = (fund) => (fund.lump && fund.sip ? 0 : fund.lump ? 1 : fund.sip ? 2 : 3);

function view(state, watch) {
  const funds = [...(state.funds ?? [])].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map((f) => ({ ...f, watched: watch.has(f.code) }));
  return {
    hasData: funds.length > 0,
    checkedAt: state.at ? new Date(state.at).toISOString() : null,
    watchingSince: state.since ?? null, // openings and closings are only known from this day on
    failed: state.ok === false,
    open: funds.filter(openness).length,
    total: funds.length,
    watching: funds.filter((f) => f.watched).length,
    funds,
    etfs: state.etfs ?? [],
    etfsFailed: !state.etfs?.length && Boolean(state.etfTried)
  };
}

// Never throws for a source failure: the last known list stays, marked as not refreshed.
export async function loadIntl({ force = false, now = Date.now() } = {}) {
  const [state, watch] = await Promise.all([loadState(), loadWatch().catch(() => new Set())]);
  const due = force || !state.tried || now - state.tried > (state.ok === false ? RETRY_AFTER_FAILURE_MS : FRESH_MS);
  if (!due) {
    // ETF prices keep their own clock, so a list saved before they existed, or one whose price fetch
    // failed, fills in on the next visit instead of waiting hours for the funds' turn.
    const etfsDue = !state.etfs?.length && (!state.etfTried || now - state.etfTried > RETRY_AFTER_FAILURE_MS);
    if (!etfsDue) return view(state, watch);
    const found = await fetchEtfs(now).catch(() => []);
    const filled = { ...state, etfTried: now, etfs: found };
    await redis(['SET', KEY, JSON.stringify(filled)]).catch(() => {});
    return view(filled, watch);
  }
  const previous = state.funds ?? [];
  // ETF prices are a separate source: if it fails, the last ones stay and the fund list still updates.
  const [fundsResult, etfsResult] = await Promise.allSettled([fetchFunds(previous), fetchEtfs(now)]);
  const etfs = etfsResult.status === 'fulfilled' && etfsResult.value.length ? etfsResult.value : state.etfs ?? [];
  const next = fundsResult.status === 'fulfilled'
    ? { at: now, tried: now, ok: true, since: state.since ?? istDate(now), funds: withChanges(fundsResult.value, previous, istDate(now), now), etfs, etfTried: now }
    : { ...state, tried: now, ok: false, etfs, etfTried: now };
  await redis(['SET', KEY, JSON.stringify(next)]).catch(() => {});
  if (next.ok) {
    const fresh = worthTelling(next.funds.filter((f) => f.changedAt === now), watch);
    if (fresh.length) await sendAlert(alertText(fresh), { now }).catch(() => {});
  }
  return view(next, watch);
}

// What opened or closed since the last email that listed changes (a day back the first time).
// Call `sent()` once the email has gone, so tomorrow's doesn't repeat it.
export async function intlNewsForEmail(intl, { now = Date.now() } = {}) {
  const since = Number((await redis(['GET', MAILED_KEY]).catch(() => ({}))).result) || now - 24 * 3600 * 1000;
  const watch = new Set((intl?.funds ?? []).filter((f) => f.watched).map((f) => f.code));
  const news = worthTelling((intl?.funds ?? []).filter((f) => f.changedAt && f.changedAt > since), watch)
    .map((f) => ({ name: f.name, change: f.change, status: statusText(f), watched: f.watched }));
  return { news, sent: () => redis(['SET', MAILED_KEY, String(now)]) };
}
