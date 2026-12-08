import { redis } from './redis.js';

// Which international mutual funds are taking new money today.
// Indian funds share an industry-wide limit on money held abroad, so fund houses switch lumpsum and
// SIP purchases off and on (often with a cap on each purchase) as room appears.
// Source: Kuvera's public fund data, no key needed. The fund list names every scheme; each scheme's
// details say whether lumpsum and SIP purchases are accepted and the largest amount taken. It is an
// unofficial feed of what one platform accepts, so the dashboard says to confirm before investing.
// Checked when the dashboard asks and the last check is over six hours old, and once a day by the
// digest cron. The day a fund opens or closes is remembered, so the list can say "opened 8 Dec".

const KEY = 'dhan:intl';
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
export function withChanges(funds, previous, today) {
  const before = new Map(previous.map((f) => [f.code, f]));
  return funds.map((fund) => {
    const old = before.get(fund.code);
    if (!old) return { ...fund, change: null, changedOn: null };
    if (openness(old) === openness(fund)) return { ...fund, change: old.change ?? null, changedOn: old.changedOn ?? null };
    return { ...fund, change: !openness(old) ? 'opened' : !openness(fund) ? 'closed' : 'changed', changedOn: today };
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

async function loadState() {
  const raw = (await redis(['GET', KEY])).result;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

const rank = (fund) => (fund.lump && fund.sip ? 0 : fund.lump ? 1 : fund.sip ? 2 : 3);

function view(state) {
  const funds = [...(state.funds ?? [])].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return {
    hasData: funds.length > 0,
    checkedAt: state.at ? new Date(state.at).toISOString() : null,
    watchingSince: state.since ?? null, // openings and closings are only known from this day on
    failed: state.ok === false,
    open: funds.filter(openness).length,
    total: funds.length,
    funds
  };
}

// Never throws for a source failure: the last known list stays, marked as not refreshed.
export async function loadIntl({ force = false, now = Date.now() } = {}) {
  const state = await loadState();
  const due = !state.tried || now - state.tried > (state.ok === false ? RETRY_AFTER_FAILURE_MS : FRESH_MS);
  if (!force && !due) return view(state);
  const previous = state.funds ?? [];
  let next;
  try {
    next = { at: now, tried: now, ok: true, since: state.since ?? istDate(now), funds: withChanges(await fetchFunds(previous), previous, istDate(now)) };
  } catch {
    next = { ...state, tried: now, ok: false };
  }
  await redis(['SET', KEY, JSON.stringify(next)]).catch(() => {});
  return view(next);
}
