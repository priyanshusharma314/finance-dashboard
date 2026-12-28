import { askGemini, geminiEnabled } from './gemini.js';
import { redis } from './redis.js';

// What each payment was for. First match wins:
//   0. your own choice for that one payment ("Only this payment" in the dashboard's category box),
//   1. your own choice for that merchant (set from the dashboard; applies to past and future payments),
//   2. for a payment you added by hand, the category you picked for it then (lib/manual.js),
//   3. built-in name rules for common Indian merchants,
//   4. a guess from Gemini (free tier) for names the rules don't know, made once per merchant and cached.
// Anything none of them knows is "Other" until you pick a category for it.
// Credits have no category. Card bill payments are "Card bill" (never spending). Transfers (money
// sent to people) count as spending. Investments and Self transfers (money moved between your own
// accounts, or taken out as cash while you keep a cash balance) are kept apart from it.

export const CATEGORIES = [
  { id: 'food', label: 'Food & dining' },
  { id: 'groceries', label: 'Groceries' },
  { id: 'travel', label: 'Travel & transport' },
  { id: 'bills', label: 'Bills & utilities' },
  { id: 'rent', label: 'Rent & home' },
  { id: 'shopping', label: 'Shopping' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'health', label: 'Health & fitness' },
  { id: 'entertainment', label: 'Entertainment' },
  { id: 'transfers', label: 'Transfers' },
  { id: 'other', label: 'Other' },
  { id: 'investments', label: 'Investments', apart: true },
  { id: 'self', label: 'Self transfers', apart: true }
];
export const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));
export const KEPT_APART = new Set(CATEGORIES.filter((c) => c.apart).map((c) => c.id));

const OVERRIDES_KEY = 'dhan:categories:overrides'; // merchant key -> category id (your choice)
const SINGLE_KEY = 'dhan:categories:tx'; // payment id -> category id (your choice for that one payment)
const AI_KEY = 'dhan:categories:ai'; // merchant key -> category id (Gemini's guess)
const AI_PAUSE_KEY = 'dhan:categories:ai:pause'; // set for a while after a failed call
const CASH_KEY = 'dhan:cash'; // set while you keep a cash balance (lib/wealth.js)
const AI_BATCH = 60;

// One key per merchant, so "SWIGGY", "Swiggy" and "SWIGGY 12345" share a category. Long digit runs
// (references, phone numbers in UPI handles) are dropped: they are noise here, and the key is what
// gets sent to the AI.
export function merchantKey(name) {
  return String(name ?? '')
    .toUpperCase()
    .replace(/\d{3,}/g, ' ')
    .replace(/[^A-Z0-9@&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

// Placeholders the parsers use when an SMS or statement row names nobody.
const NAMELESS = /^(?:[A-Z ]+ )?TRANSACTION$|^UNNAMED/;

const RULES = [
  ['investments', /\b(?:GROWW|ZERODHA|KITE|UPSTOX|ANGEL ?ONE|KUVERA|PAYTM MONEY|INDMONEY|SMALLCASE|ET ?MONEY|COIN BY|DHAN|MUTUAL FUNDS?|MF UTILITIES|NCL|ICCL|INDIAN CLEARING|BSE ?STAR|NSE ?CLEARING|CAMS|KFIN|SIP|NPS|PPF|SUKANYA|DEMAT)\b/],
  ['subscriptions', /\b(?:NETFLIX|SPOTIFY|AMAZON ?PRIME|PRIME ?VIDEO|HOTSTAR|DISNEY|JIO ?CINEMA|JIOHOTSTAR|SONY ?LIV|ZEE5|YOUTUBE|APPLE ?(?:COM|SERVICES|MEDIA)|ICLOUD|GOOGLE ?(?:ONE|PLAY|STORAGE|WORKSPACE)|OPENAI|CHATGPT|ANTHROPIC|CLAUDE|MICROSOFT|OFFICE ?365|ADOBE|NOTION|CANVA|FIGMA|GITHUB|VERCEL|DROPBOX|LINKEDIN|AUDIBLE|KINDLE|PATREON|MEDIUM|SUBSTACK)\b/],
  ['groceries', /\b(?:BLINKIT|GROFERS|ZEPTO(?! CAFE)|INSTAMART|BIG ?BASKET|BB ?NOW|DMART|AVENUE SUPERMARTS|JIO ?MART|NATURES BASKET|MORE RETAIL|SPENCERS?|RELIANCE (?:FRESH|SMART|RETAIL)|SMART BAZAAR|STAR BAZAAR|COUNTRY DELIGHT|MILKBASKET|LICIOUS|FRESH ?TO ?HOME|SUPER ?MARKET|HYPERMARKET|KIRANA|GROCER(?:Y|IES)?|PROVISION|VEGETABLES?|FRUITS?|DAIRY|MILK)\b/],
  ['food', /\b(?:SWIGGY|ZOMATO|EATSURE|EATCLUB|ZEPTO CAFE|DOMINO|PIZZA|MCDONALD|KFC|BURGER|SUBWAY|STARBUCKS|CHAAYOS|THIRD WAVE|BLUE TOKAI|BARISTA|CCD|CAFE|COFFEE|TEA|CHAI|BAKERY|BAKERS|CAKES?|SWEETS|HALDIRAM|BIKANERVALA|RESTAURANT|RESTRO|DHABA|BIRYANI|KITCHEN|FOODS?|EATERY|BAR|PUB|BREW|DINE|DINING|CANTEEN|MESS|TIFFIN)\b/],
  ['travel', /\b(?:UBER|OLA|RAPIDO|BLU ?SMART|NAMMA YATRI|IRCTC|RAILWAY|METRO|MAKEMYTRIP|MMT|GOIBIBO|CLEARTRIP|YATRA|IXIGO|EASEMYTRIP|INDIGO|INTERGLOBE|AIR ?INDIA|AKASA|SPICEJET|VISTARA|REDBUS|ABHIBUS|AIRBNB|OYO|HOTELS?|RESORT|FASTAG|TOLL|PARKING|PETROL|FUEL|HPCL|BPCL|IOCL|INDIAN OIL|HINDUSTAN PETROLEUM|BHARAT PETROLEUM|SHELL|NAYARA|TRAVELS?|CABS?|TAXI)\b/],
  ['bills', /\b(?:ELECTRICITY|BESCOM|MSEDCL|BSES|TATA POWER|ADANI (?:ELECTRICITY|GAS)|TORRENT POWER|CESC|TNEB|KSEB|POWER|AIRTEL|JIO|RELIANCE JIO|VODAFONE|BSNL|ACT FIBERNET|HATHWAY|EXCITEL|BROADBAND|FIBER|POSTPAID|PREPAID|RECHARGE|DTH|TATA ?PLAY|DISH ?TV|GAS|INDANE|BHARAT ?GAS|HP ?GAS|MAHANAGAR|WATER|BBPS|BILL ?PAY(?:MENT)?|INSURANCE|LIC|POLICY ?BAZAAR|ACKO|ERGO|LOMBARD|STAR HEALTH|NIVA BUPA|EMI|LOAN|TAX|GST)\b/],
  ['rent', /\b(?:RENT|RENTAL|NO ?BROKER|NESTAWAY|HOUSING|SOCIETY|MAINTENANCE|APARTMENT|LANDLORD|URBAN ?COMPANY|URBANCLAP)\b/],
  ['health', /\b(?:APOLLO|PHARMACY|PHARMA|PHARMEASY|NETMEDS|TATA ?1MG|1MG|MEDPLUS|WELLNESS|CHEMISTS?|MEDICALS?|MEDICINES?|HOSPITAL|CLINIC|DIAGNOSTICS?|PATHOLOGY|PATH ?LABS?|PRACTO|DENTAL|DOCTOR|DR|CULT ?FIT|CULT|GYM|FITNESS|YOGA)\b/],
  ['entertainment', /\b(?:BOOKMYSHOW|BOOK MY SHOW|PVR|INOX|CINEPOLIS|CINEMAS?|DISTRICT|PAYTM INSIDER|SKILLBOX|STEAM|PLAYSTATION|XBOX|NINTENDO|GAMING|DREAM11|CONCERT|EVENTS?)\b/],
  ['shopping', /\b(?:AMAZON|AMZN|FLIPKART|MYNTRA|AJIO|NYKAA|MEESHO|TATA ?CLIQ|SNAPDEAL|CROMA|RELIANCE DIGITAL|VIJAY SALES|DECATHLON|IKEA|PEPPERFRY|LIFESTYLE|SHOPPERS STOP|WESTSIDE|PANTALOONS|MAX FASHION|ZARA|H&M|UNIQLO|LENSKART|TANISHQ|PURPLLE|FIRSTCRY|BOAT|APPLE ?STORE|STORES?|FASHIONS?|GARMENTS|ELECTRONICS|MOBILES?|FOOTWEAR|SHOES?)\b/],
  // A transfer the bank itself marks as to your own account.
  ['self', /\b(?:SELF|OWN ACCOUNT|OWN A\/?C)\b/],
  // Last: a UPI handle or a bank-to-bank transfer with no shop name in it is most likely a person.
  ['transfers', /@|^(?:MR|MRS|MS|MISS|SHRI|SMT|KUMARI) |\b(?:NEFT|IMPS|RTGS|FUND TRANSFER|TRANSFER TO|TRF)\b/]
];

// Taking cash out of a bank account (an ATM or a branch counter), by the name on the alert.
const CASH_OUT = /\b(?:ATM|ATW|NWD|EAW|CASH ?WDL|CASH ?WITHDRAW(?:AL|N)?|CASH AT)\b/i;
export const isCashWithdrawal = (tx) => Boolean(tx) && tx.kind === 'debit' && !tx.card && tx.source !== 'manual' && CASH_OUT.test(String(tx.merchant ?? ''));

export function ruleCategory(key) {
  if (!key || NAMELESS.test(key)) return 'other';
  return RULES.find(([, pattern]) => pattern.test(key))?.[0] ?? null;
}

const toMap = (flat = []) => {
  const map = new Map();
  for (let i = 0; i + 1 < flat.length; i += 2) if (CATEGORY_IDS.has(flat[i + 1])) map.set(flat[i], flat[i + 1]);
  return map;
};

export async function loadCategoryState() {
  const [overrides, ai, single, cash] = await Promise.all([redis(['HGETALL', OVERRIDES_KEY]), redis(['HGETALL', AI_KEY]), redis(['HGETALL', SINGLE_KEY]), redis(['GET', CASH_KEY])]);
  let cashSince = null;
  try { const at = JSON.parse(cash.result ?? 'null')?.at; cashSince = typeof at === 'string' ? at : null; } catch { /* no cash balance kept */ }
  return { overrides: toMap(overrides.result), ai: toMap(ai.result), single: toMap(single.result), cashSince };
}

// (tx) -> { id, source }: source is 'once' (your choice for that payment), 'you', 'picked', 'rule', 'ai', or null when nothing knew the merchant (id 'other').
// While you keep a cash balance (cashSince: when you set it), cash taken out of the bank after that
// is a move into your wallet, not spending: what you then pay in cash is what counts.
export function categorizer({ overrides = new Map(), ai = new Map(), single = new Map(), cashSince = null } = {}) {
  return (tx) => {
    if (tx.id && single.has(tx.id)) return { id: single.get(tx.id), source: 'once' };
    const key = merchantKey(tx.merchant);
    if (overrides.has(key)) return { id: overrides.get(key), source: 'you' };
    if (CATEGORY_IDS.has(tx.pickedCategory)) return { id: tx.pickedCategory, source: 'picked' };
    if (cashSince && tx.receivedAt > cashSince && isCashWithdrawal(tx)) return { id: 'self', source: 'rule' };
    const rule = ruleCategory(key);
    if (rule) return { id: rule, source: 'rule' };
    if (ai.has(key)) return { id: ai.get(key), source: 'ai' };
    return { id: 'other', source: null };
  };
}

export async function setOverride(merchant, category) {
  const key = merchantKey(merchant);
  if (!key) throw new Error('No merchant to set.');
  if (category === 'auto') await redis(['HDEL', OVERRIDES_KEY, key]);
  else await redis(['HSET', OVERRIDES_KEY, key, category]);
  return key;
}

// A category for one payment only, by its id: an SMS or card alert (a hash), one added by hand, or a
// statement row. "auto" takes the choice away again.
export const PAYMENT_ID = /^(?:[a-f0-9]{64}|manual:[a-f0-9]{16}|statement:[A-Za-z0-9 :.\-]{1,80})$/;
export async function setSingle(id, category) {
  if (!PAYMENT_ID.test(String(id ?? ''))) throw new Error('No payment to set.');
  if (category === 'auto') await redis(['HDEL', SINGLE_KEY, id]);
  else await redis(['HSET', SINGLE_KEY, id, category]);
}
// When a hand-added payment is replaced by its SMS (lib/manual.js), its category goes with it.
export async function moveSingle(fromId, toId, fallback = null) {
  const own = (await redis(['HGET', SINGLE_KEY, fromId])).result;
  const category = CATEGORY_IDS.has(own) ? own : CATEGORY_IDS.has(fallback) ? fallback : null;
  if (own) await redis(['HDEL', SINGLE_KEY, fromId]);
  if (category) await redis(['HSETNX', SINGLE_KEY, toId, category]);
  return category;
}

export const aiEnabled = geminiEnabled;

const SYSTEM = `You sort payees from Indian bank and card alerts into spending categories for a personal budget.
Each line is a payee name as it appears in an SMS or bank statement: often shortened, upper-case, sometimes a UPI handle.
Categories:
- food: restaurants, cafes, tea stalls, food delivery, bakeries, sweet shops
- groceries: supermarkets, quick-commerce grocery apps, milk, vegetables, kirana stores
- travel: cabs, autos, trains, flights, buses, hotels, fuel, tolls, parking
- bills: electricity, mobile, broadband, gas, water, DTH, insurance premiums, loan EMIs, taxes
- rent: rent, housing society, maintenance, home services
- shopping: online and offline retail, clothes, electronics, general stores
- subscriptions: recurring digital services and software
- health: pharmacies, hospitals, clinics, labs, gyms
- entertainment: movies, events, games
- investments: mutual funds, stocks, brokers, SIPs, deposits
- transfers: a private person's name or a personal UPI handle (money sent to someone, not a business)
- other: none of these, or you can't tell
Judge from the name alone. A shop named after its owner is still a shop if the name says so (e.g. "SHARMA MEDICALS" is health). A bare personal name, with or without Mr/Ms/Shri/Smt, is a transfer.
Answer with one result per numbered line.`;

const SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          line: { type: 'integer' },
          // "self" is never guessed from a name: Kosh sets it from the money's own trail, or you do.
          category: { type: 'string', enum: CATEGORIES.map((c) => c.id).filter((id) => id !== 'self') }
        },
        required: ['line', 'category']
      }
    }
  },
  required: ['results']
};

// Why the AI is paused, kept with the pause so the dashboard can say so.
const PAUSE_SECONDS = { key: 3600, limit: 900, busy: 900, reply: 900, request: 3600 };
async function pause(reason, detail) {
  console.error(`Category AI paused (${reason}):`, detail);
  await redis(['SET', AI_PAUSE_KEY, reason, 'EX', String(PAUSE_SECONDS[reason])]);
}

// { reason, minutes } while the AI is paused after a failed call, else null.
export async function aiPause() {
  if (!aiEnabled()) return null;
  const [value, ttl] = await Promise.all([redis(['GET', AI_PAUSE_KEY]), redis(['TTL', AI_PAUSE_KEY])]);
  if (!value.result) return null;
  const reason = value.result in PAUSE_SECONDS ? value.result : 'busy';
  return { reason, minutes: Math.max(1, Math.ceil((ttl.result ?? 60) / 60)) };
}

// Ask Gemini about merchants nothing else recognised; caches every answer (unknown ones as "other")
// so each merchant is asked about once. Only the merchant keys are sent: no amounts, dates or
// account details. Names it skips stay unsorted and are asked about again next time.
// Returns how many were sorted, or null when the AI is off, paused or failed.
export async function guessCategories(keys, { ai } = { ai: new Map() }) {
  if (!aiEnabled() || !keys.length) return null;
  if ((await redis(['GET', AI_PAUSE_KEY])).result) return null;
  const batch = keys.slice(0, AI_BATCH);
  const { data, error, detail } = await askGemini({
    system: SYSTEM,
    input: batch.map((key, i) => `${i + 1}. ${key}`).join('\n'),
    schema: SCHEMA,
    maxTokens: 8000,
    timeoutMs: 45_000
  });
  if (error) {
    await pause(error === 'off' ? 'key' : error, detail);
    return null;
  }
  if (!Array.isArray(data?.results)) {
    await pause('reply', 'no results in the reply');
    return null;
  }
  const answers = new Map();
  for (const r of data.results) {
    if (Number.isInteger(r?.line) && r.line >= 1 && r.line <= batch.length && CATEGORY_IDS.has(r.category)) answers.set(batch[r.line - 1], r.category);
  }
  if (!answers.size) {
    await pause('reply', 'no usable answers');
    return null;
  }
  await redis(['HSET', AI_KEY, ...[...answers].flat()]);
  for (const [key, category] of answers) ai.set(key, category);
  if (answers.size < batch.length) console.error(`Category AI skipped ${batch.length - answers.size} of ${batch.length} names.`);
  return answers.size;
}
