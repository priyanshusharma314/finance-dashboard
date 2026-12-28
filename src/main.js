import './theme.css';
import { calm, countTo, EASE, grow, reveal, rise, smoothPath } from './motion.js';
import { GOAL_TRACK_LABEL, goalsOf } from '../lib/goals.js';
import { netWorthOf } from '../lib/networth.js';

const $ = (selector) => document.querySelector(selector);
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rupeeWhole = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const rupeeRound = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise) => (paise % 100 ? rupee : rupeeWhole).format(paise / 100); // ₹300.90, ₹5,000
const moneyRound = (paise) => rupeeRound.format(paise / 100);

// Merchant names come from SMS text, which payees partly control: always escape before rendering.
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const IST = 'Asia/Kolkata';
const istDay = (date) => new Date(date).toLocaleDateString('en-CA', { timeZone: IST });
function when(iso) {
  const time = new Date(iso).toLocaleTimeString('en-IN', { timeZone: IST, hour: 'numeric', minute: '2-digit' });
  const today = istDay(Date.now());
  const yesterday = istDay(Date.now() - 864e5);
  const day = istDay(iso);
  if (day === today) return `Today, ${time}`;
  if (day === yesterday) return `Yesterday, ${time}`;
  const date = new Date(iso);
  return `${date.toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', ...(yearOf(date) !== yearOf(new Date()) ? { year: 'numeric' } : {}) })}, ${time}`;
}
function yearOf(date) { return date.toLocaleDateString('en-IN', { timeZone: IST, year: 'numeric' }); }
// "31 Dec", or "31 Dec 2025" when it isn't this year.
const shortDate = (iso) => {
  const date = new Date(iso);
  return date.toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', ...(yearOf(date) !== yearOf(new Date()) ? { year: 'numeric' } : {}) });
};
const accountName = (a) => `${a.bank}${a.accountHint ? ` ••${a.accountHint}` : ''}`;
const empty = (text) => `<p class="empty">${esc(text)}</p>`;
const short = (paise) => { // ₹1.2L, ₹45k, ₹900 for chart labels
  const r = paise / 100;
  return r >= 1e5 ? `₹${(r / 1e5).toFixed(r >= 1e6 ? 0 : 1)}L` : r >= 1e3 ? `₹${Math.round(r / 1e3)}k` : `₹${Math.round(r)}`;
};

let lastLoaded = 0;

// Categories (ids match lib/categories.js). Investments and Self transfers are kept apart from spending.
const CATEGORIES = [
  ['food', 'Food & dining', 'Food'], ['groceries', 'Groceries', 'Groceries'], ['travel', 'Travel & transport', 'Travel'],
  ['bills', 'Bills & utilities', 'Bills'], ['rent', 'Rent & home', 'Rent & home'], ['shopping', 'Shopping', 'Shopping'],
  ['subscriptions', 'Subscriptions', 'Subscriptions'], ['health', 'Health & fitness', 'Health'], ['entertainment', 'Entertainment', 'Fun'],
  ['transfers', 'Transfers', 'Transfer'], ['other', 'Other', 'Other'], ['investments', 'Investments', 'Investment'], ['self', 'Self transfers', 'Self transfer']
];
const KEPT_APART = new Set(['investments', 'self']);
const CATEGORY = new Map(CATEGORIES.map(([id, label, tag]) => [id, { label, tag }]));
const categoryLabel = (id) => CATEGORY.get(id)?.label ?? 'Other';
const SOURCE_TEXT = { once: 'set by you for this payment', you: 'set by you', picked: 'picked when you added it', rule: 'recognised from the name', ai: 'guessed by AI' };

// A payment's category as a small tag; tapping it lets you change it for that merchant.
function categoryTag(t) {
  if (t.kind !== 'debit' || !t.category) return '';
  if (t.category === 'cardbill') return '<span class="cat-tag cat-cardbill" title="Card bill payment: the card\'s own purchases are counted instead">Card bill</span>';
  const meta = CATEGORY.get(t.category) ?? CATEGORY.get('other');
  const unsorted = t.categorySource === null || t.categorySource === undefined;
  return `<button type="button" class="cat-tag cat-${esc(t.category)}${unsorted ? ' unsorted' : ''}" data-merchant="${esc(t.merchant)}" data-category="${esc(t.category)}" data-source="${esc(t.categorySource ?? '')}"${t.id ? ` data-tx="${esc(t.id)}"` : ''} title="${esc(`${meta.label}${unsorted ? ' · not recognised yet' : ` · ${SOURCE_TEXT[t.categorySource] ?? ''}`} — tap to change`)}">${t.categorySource === 'ai' ? '<i class="ai" aria-hidden="true">✦</i>' : ''}${esc(meta.tag)}</button>`;
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3200);
}

function showLogin() {
  revealed = false;
  $('#appView').hidden = true;
  $('#loginView').hidden = false;
  $('#password').value = '';
  $('#password').focus();
}

function showApp() {
  $('#loginView').hidden = true;
  $('#appView').hidden = false;
}

// Show the dashboard; the first time, its panels fade up in reading order.
let revealed = false;
function enter() {
  showApp();
  if (revealed) return;
  revealed = true;
  reveal(document.querySelectorAll('#appView .topbar, #appView .panel'));
}

let animateNext = true; // grow bars, count figures and stagger rows on the first render after load or sign-in
let animatePortfolio = true;
let activeIssuer = null; // the open card in the wallet stack
let monthly = [];
let selectedMonth = null;
let daily = { points: [], last: 0, days: [], month: '' };
let lastData = null;
let flowSplit = 'category'; // Spending flow bars: split by category or by account
let monthOrder = []; // categories in the flow chart, biggest over six months first

// Figures in elements that are re-created on every render count up only on the first one.
const figure = (el, value, format) => (animateNext ? countTo(el, value, format) : (el.textContent = format(value)));

function renderHero(data) {
  const { totals } = data;
  $('#monthLabel').textContent = data.monthLabel;
  countTo($('#heroSpent'), totals.spentPaise, moneyRound);
  countTo($('#heroReceived'), totals.receivedPaise, moneyRound);
  $('#heroCount').textContent = String(totals.count);

  renderSplit(data);
  const apart = [[totals.investedPaise, 'invested'], [totals.movedPaise, 'moved between your accounts']].filter(([paise]) => paise > 0);
  $('#heroNote').textContent = apart.length ? `Not counted as spending: ${apart.map(([paise, what]) => `${moneyRound(paise)} ${what}`).join(' · ')}` : '';
  const trend = $('#heroTrend');
  const diff = totals.spentPaise - totals.lastMonthToDatePaise;
  if (!totals.lastMonthToDatePaise) {
    trend.className = 'trend';
    trend.textContent = 'No data for last month yet to compare.';
  } else {
    trend.className = `trend ${diff > 0 ? 'warning' : 'positive'}`;
    trend.innerHTML = `${diff > 0 ? '↑' : '↓'} ${esc(moneyRound(Math.abs(diff)))} <span>${diff > 0 ? 'more' : 'less'} than this point last month</span>`;
  }
}

// This month's spending split: bank accounts vs credit cards (card bills paid from a bank are in neither).
function renderSplit(data) {
  const { spentPaise, bankSpentPaise = 0, cardSpentPaise = 0 } = data.totals;
  const split = $('#heroSplit');
  if (!spentPaise || !cardSpentPaise) { split.innerHTML = ''; return; }
  const pctOf = (paise) => Math.round((paise / spentPaise) * 100);
  split.innerHTML = `<div class="split-bar"><span class="bank" data-grow data-pct="${(bankSpentPaise / spentPaise) * 100}" data-delay="250"></span><span class="card" data-grow data-pct="${(cardSpentPaise / spentPaise) * 100}" data-delay="380"></span></div>`
    + `<p><i class="bank"></i><span>Bank accounts</span><b>${esc(moneyRound(bankSpentPaise))}</b><em>${pctOf(bankSpentPaise)}%</em></p>`
    + `<p><i class="card"></i><span>Credit cards</span><b>${esc(moneyRound(cardSpentPaise))}</b><em>${pctOf(cardSpentPaise)}%</em></p>`
    + (data.totals.cardBillsPaise ? `<small class="split-note">Card bills paid from bank accounts (${esc(moneyRound(data.totals.cardBillsPaise))}) aren't counted again.</small>` : '');
  grow(split, animateNext);
}

function renderMetrics(data) {
  // Bank accounts only: cash in hand has its own row under My accounts.
  const withBalance = data.accounts.filter((a) => a.balancePaise !== null && a.bank !== 'Cash');
  if (withBalance.length) {
    countTo($('#balanceValue'), withBalance.reduce((s, a) => s + a.balancePaise, 0), moneyRound);
    $('#balanceNote').textContent = withBalance.length === 1
      ? `${accountName(withBalance[0])} · ${balanceBasis(withBalance[0])}`
      : `${withBalance.length} accounts · SMS and bank statements`;
  } else {
    countTo($('#balanceValue'), null);
    $('#balanceNote').textContent = 'Appears once an SMS includes “Avl bal” or a statement arrives';
  }

  countTo($('#todayValue'), data.totals.spentTodayPaise, moneyRound);
  $('#todayNote').textContent = new Date().toLocaleDateString('en-IN', { timeZone: IST, weekday: 'long', day: 'numeric', month: 'short' });

  if (data.biggest) {
    countTo($('#biggestValue'), data.biggest.amountPaise, moneyRound);
    $('#biggestNote').textContent = `${data.biggest.merchant} · ${shortDate(data.biggest.receivedAt)}`;
  } else {
    countTo($('#biggestValue'), null);
    $('#biggestNote').textContent = 'No spending this month yet';
  }
}

// This month's spending per day as a smooth line. Square-root scale: one big SIP/rent day would otherwise
// flatten every normal day to nothing. Hover or drag across it to read any day.
function renderChart(data) {
  $('#chartTitle').textContent = data.monthLabel;
  const days = data.daily;
  const n = days.length;
  const future = days.findIndex((d) => d.future);
  const last = future < 0 ? n - 1 : Math.max(future - 1, 0);
  const max = Math.sqrt(Math.max(...days.map((d) => d.spentPaise), 1));
  const x = (i) => (n > 1 ? (i / (n - 1)) * 100 : 50);
  const points = days.slice(0, last + 1).map((d, i) => [x(i), 37 - (Math.sqrt(d.spentPaise) / max) * 33]);
  const line = smoothPath(points);
  const area = points.length > 1 ? `${line} L${points.at(-1)[0].toFixed(2)},40 L0,40 Z` : '';
  daily = { points, last, days, month: data.monthLabel.slice(0, 3) };
  const chart = $('#spendChart');
  chart.innerHTML = '<div class="daily-stage">'
    + `<div class="daily-plot" data-grow data-clip data-delay="200"><svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="dailyFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="fill-top"></stop><stop offset="1" class="fill-bottom"></stop></linearGradient></defs><path class="daily-area" d="${area}" fill="url(#dailyFill)"></path><path class="daily-line" d="${line}"></path></svg></div>`
    + '<span class="daily-guide"></span><span class="daily-dot"></span></div>'
    + `<div class="daily-axis">${days.map((d, i) => (d.day === 1 || d.day % 5 === 0 ? `<span data-left="${x(i).toFixed(2)}">${d.day}</span>` : '')).join('')}</div>`;
  chart.querySelectorAll('[data-left]').forEach((label) => { label.style.left = `${label.dataset.left}%`; });
  grow(chart, animateNext);
  pointDaily(last, true);
}

function pointDaily(index, resting = false) {
  const { points, days } = daily;
  const chart = $('#spendChart');
  const dot = chart.querySelector('.daily-dot');
  if (!points.length || !dot) return;
  const i = Math.max(0, Math.min(index, points.length - 1));
  const [px, py] = points[i];
  dot.style.left = `${px}%`;
  dot.style.top = `${(py / 40) * 100}%`;
  chart.querySelector('.daily-guide').style.left = `${px}%`;
  chart.classList.toggle('scrubbing', !resting);
  const d = days[i];
  $('#dailyReadout').innerHTML = `${esc(resting ? 'Today' : `${d.day} ${daily.month}`)} <b>${esc(moneyRound(d.spentPaise))}</b>`;
}

// Six months of spending, bank accounts and cards stacked. Tap a month for its breakdown.
const monthName = (key) => new Date(`${key}-15T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, month: 'long', year: 'numeric' });
function renderMonthly(data, animate = animateNext) {
  monthly = data.monthly ?? [];
  if (!monthly.some((m) => m.month === selectedMonth)) selectedMonth = monthly.at(-1)?.month ?? null;
  const totals = new Map();
  for (const m of monthly) for (const [id, paise] of Object.entries(m.categories ?? {})) totals.set(id, (totals.get(id) ?? 0) + paise);
  monthOrder = [...totals].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  $('#flowLegend').innerHTML = flowSplit === 'account' ? '<span><i class="bank"></i>Bank accounts</span><span><i class="card"></i>Credit cards</span>' : '';
  const max = Math.max(...monthly.map((m) => m.spentPaise), 1);
  const chart = $('#monthlyChart');
  chart.innerHTML = monthly.map((m, i) => {
    const of = (paise) => (m.spentPaise ? ((paise / m.spentPaise) * 100).toFixed(2) : 0);
    // Stacked top to bottom, so the biggest category sits at the bottom of the bar.
    const parts = flowSplit === 'account'
      ? `<span class="card" data-now="${of(m.cardSpentPaise)}"></span><span class="bank" data-now="${of(m.bankSpentPaise)}"></span>`
      : [...monthOrder].reverse().filter((id) => m.categories?.[id]).map((id) => `<span class="cat-${esc(id)}" data-now="${of(m.categories[id])}"></span>`).join('');
    const on = m.month === selectedMonth;
    return `<button type="button" class="month${m.current ? ' current' : ''}${on ? ' selected' : ''}" data-month="${esc(m.month)}" aria-pressed="${on}" aria-label="${esc(`${monthName(m.month)}: ${moneyRound(m.spentPaise)}`)}">`
      + `<b>${m.spentPaise ? esc(m.current ? moneyRound(m.spentPaise) : short(m.spentPaise)) : ''}</b>`
      + `<span class="month-track"><span class="month-bar" data-grow data-dim="height" data-pct="${m.spentPaise ? Math.max(2, (m.spentPaise / max) * 100).toFixed(2) : 0}" data-delay="${120 + i * 70}">`
      + `${parts}</span></span>`
      + `<small>${esc(m.label)}</small></button>`;
  }).join('');
  chart.querySelectorAll('[data-now]').forEach((el) => { el.style.height = `${el.dataset.now}%`; });
  grow(chart, animate);
  showMonth();
}

function showMonth() {
  const m = monthly.find((x) => x.month === selectedMonth);
  if (!m) { $('#monthReadout').innerHTML = ''; return; }
  let parts;
  if (flowSplit === 'account') {
    parts = `<span><i class="bank"></i>Bank ${esc(moneyRound(m.bankSpentPaise))}</span><span><i class="card"></i>Cards ${esc(moneyRound(m.cardSpentPaise))}</span>`;
  } else {
    const list = Object.entries(m.categories ?? {}).sort((a, b) => b[1] - a[1]);
    parts = list.slice(0, 4).map(([id, paise]) => `<span><i class="cat-${esc(id)}"></i>${esc(CATEGORY.get(id)?.tag ?? 'Other')} ${esc(moneyRound(paise))}</span>`).join('')
      + (list.length > 4 ? `<em>+${list.length - 4} more</em>` : '');
  }
  $('#monthReadout').innerHTML = `<b>${esc(monthName(m.month))}</b><strong>${esc(moneyRound(m.spentPaise))}</strong>${parts}`;
}

// A donut drawn segment by segment (SVG attributes, no inline styles). parts: [{ value, cls, title }].
function donut(parts, { label, sub }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  let offset = 25; // start at 12 o'clock; the circle's circumference is 100
  let before = 0;
  const gap = parts.length > 1 ? 0.8 : 0;
  const rings = parts.map((p) => {
    const share = (p.value / total) * 100;
    const length = Math.max(share - gap, 0.3);
    const ring = `<circle class="seg ${p.cls}" cx="21" cy="21" r="15.915" stroke-dasharray="${length.toFixed(2)} ${(100 - length).toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" data-grow data-dash="${length.toFixed(2)} ${(100 - length).toFixed(2)}" data-delay="${Math.round(200 + before * 8)}"><title>${esc(p.title)}</title></circle>`;
    offset -= share;
    before += share;
    return ring;
  }).join('');
  return `<div class="donut"><svg viewBox="0 0 42 42" role="img" aria-label="${esc(label)}"><circle class="donut-track" cx="21" cy="21" r="15.915"></circle>${rings}</svg><div class="donut-centre"><b class="figure" data-total="${total}">${esc(short(total))}</b><small>${esc(sub)}</small></div></div>`;
}

// This month's spending per account.
function renderPaidFrom(data) {
  const spendOf = (a) => a.spendingPaise ?? a.spentPaise;
  const parts = data.accounts.filter((a) => spendOf(a) > 0).sort((a, b) => spendOf(b) - spendOf(a));
  const total = parts.reduce((s, a) => s + spendOf(a), 0);
  const box = $('#paidFrom');
  if (!total) { box.innerHTML = empty('No spending recorded this month yet.'); return; }
  box.innerHTML = donut(parts.map((a, i) => ({ value: spendOf(a), cls: `seg-${i % 6}`, title: `${accountName(a)}: ${moneyRound(spendOf(a))}` })), { label: 'Spending by account', sub: `${parts.length} account${parts.length === 1 ? '' : 's'}` })
    + `<ul class="donut-legend">${parts.map((a, i) => `<li><i class="seg-${i % 6}"></i><span>${esc(accountName(a))}</span><b>${esc(moneyRound(spendOf(a)))}</b><em>${Math.round((spendOf(a) / total) * 100)}%</em></li>`).join('')}</ul>`;
  grow(box, animateNext);
  figure(box.querySelector('[data-total]'), total, short);
  rise(box.querySelector('.donut-legend'), animateNext);
}

// This month's spending by category, with Investments and Self transfers shown apart.
let sorting = false; // the AI is sorting new merchants right now
const PAUSE_TEXT = { limit: 'Gemini free-tier limit reached', key: 'Gemini rejected the API key', busy: "Gemini didn't respond", reply: "Gemini's reply couldn't be read", request: 'Gemini rejected the request' };
// Budgets (lib/budgets.js): suggested from your last three full months until you set one.
const budgetOf = (id) => (lastData?.budgets ?? []).find((b) => b.id === id) ?? null;
const BUDGET_STATUS = {
  ok: (b) => (b.spentPaise >= b.budgetPaise ? 'Right on budget' : `On track · ${moneyRound(b.budgetPaise - b.spentPaise)} left`),
  fast: (b) => `Faster than usual · ${moneyRound(Math.max(0, b.budgetPaise - b.spentPaise))} left`,
  over: (b) => `Over by ${moneyRound(b.spentPaise - b.budgetPaise)}`
};
function renderCategories(data, animate = animateNext) {
  const c = data.categories ?? { spending: [], apart: [], pending: 0, ai: false };
  $('#categoryMonth').textContent = data.monthLabel;
  const total = c.spending.reduce((s, x) => s + x.spentPaise, 0);
  const box = $('#categoryBreakdown');
  if (!total) {
    box.innerHTML = empty('No spending recorded this month yet.');
  } else {
    const top = c.spending[0].spentPaise;
    box.innerHTML = donut(c.spending.map((x) => ({ value: x.spentPaise, cls: `cat-${x.id}`, title: `${categoryLabel(x.id)}: ${moneyRound(x.spentPaise)}` })), { label: 'Spending by category', sub: 'spent' })
      + `<ul class="category-list">${c.spending.map((x, i) => {
        const b = budgetOf(x.id);
        const bar = b
          ? `<span class="cat-bar budget ${b.status}"><span data-grow data-pct="${Math.min(100, (x.spentPaise / b.budgetPaise) * 100).toFixed(2)}" data-delay="${300 + i * 60}"></span><i class="pace" data-left="${Math.min(100, (b.expectedPaise / b.budgetPaise) * 100).toFixed(2)}" title="Where you'd usually be by today"></i></span>`
          : `<span class="cat-bar"><span data-grow data-pct="${((x.spentPaise / top) * 100).toFixed(2)}" data-delay="${300 + i * 60}"></span></span>`;
        const line = b
          ? `<span class="budget-line ${b.status}">${esc(BUDGET_STATUS[b.status](b))} · <button type="button" class="link-button" data-budget="${esc(x.id)}">${esc(moneyRound(b.budgetPaise))} budget</button></span>`
          : `<span class="budget-line"><button type="button" class="link-button" data-budget="${esc(x.id)}">Set a budget</button></span>`;
        return `<li class="cat-${esc(x.id)}"><i></i><span class="cat-name"><b>${esc(categoryLabel(x.id))}</b><small>${esc(x.merchants.join(', '))}${x.count > x.merchants.length ? ` · ${x.count} payments` : ''}</small></span><b>${esc(moneyRound(x.spentPaise))}</b><em>${Math.round((x.spentPaise / total) * 100)}%</em>${bar}${line}</li>`;
      }).join('')}</ul>`;
    box.querySelectorAll('.pace[data-left]').forEach((el) => { el.style.left = `${el.dataset.left}%`; });
    grow(box, animate);
    figure(box.querySelector('[data-total]'), total, short);
    rise(box.querySelector('.category-list'), animate);
  }
  const apart = c.apart.length
    ? `<span class="apart-label">Kept apart</span>${c.apart.map((x) => `<span class="apart-chip cat-${esc(x.id)}"><i></i>${esc(categoryLabel(x.id))} <b>${esc(moneyRound(x.spentPaise))}</b></span>`).join('')}`
    : '';
  const plural = (n) => `${n} merchant${n === 1 ? '' : 's'}`;
  let note;
  if (sorting) note = `<span class="category-note busy"><span class="spark" aria-hidden="true">✦</span>Sorting ${plural(c.pending)} with AI…</span>`;
  else if (c.pending && c.ai && c.aiPaused) note = `<span class="category-note"><span class="spark" aria-hidden="true">✦</span>${plural(c.pending)} left in Other · ${PAUSE_TEXT[c.aiPaused.reason] ?? PAUSE_TEXT.busy}, AI tries again in ${c.aiPaused.minutes} min</span>`;
  else if (c.pending && c.ai) note = `<span class="category-note"><span class="spark" aria-hidden="true">✦</span>${plural(c.pending)} left in Other · AI sorts more on your next visit</span>`;
  else if (c.pending) note = `<span class="category-note">${plural(c.pending)} not recognised yet are in Other · tap a tag to sort</span>`;
  else note = '<span class="category-note">Tap any category tag to change it</span>';
  const fast = (data.budgets ?? []).filter((x) => x.status !== 'ok');
  const warn = fast.length ? `<span class="category-note budget-warn">${esc(fast.map((x) => `${categoryLabel(x.id)} ${x.status === 'over' ? 'over budget' : 'running fast'}`).join(' · '))}</span>` : '';
  $('#categoryFoot').innerHTML = warn + apart + note;
}

// The background's mood (theme.css): coral when one budget is more than 10% over or two are
// running fast or over, gold when every budget is on pace, the usual colours otherwise.
function moodOf(budgets = []) {
  if (!budgets.length) return null;
  const off = budgets.filter((b) => b.status !== 'ok');
  if (off.length >= 2 || off.some((b) => b.status === 'over' && b.spentPaise > b.budgetPaise * 1.1)) return 'tight';
  return off.length ? null : 'good';
}
function renderMood(data) {
  const mood = moodOf(data.budgets);
  if (mood) document.body.dataset.mood = mood;
  else delete document.body.dataset.mood;
}

// Merchants the rules don't know: ask the AI in the background (a few rounds per visit), then refresh.
let sortRounds = 0;
async function sortNewMerchants() {
  if (sorting || sortRounds >= 3) return;
  sorting = true;
  sortRounds += 1;
  renderCategories(lastData, false);
  let result = null;
  try {
    const response = await fetch('/api/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'guess' }) });
    if (response.ok) result = await response.json();
  } catch { /* try again on the next visit */ }
  sorting = false;
  if (result?.sorted) {
    toast(`AI sorted ${result.sorted} merchant${result.sorted === 1 ? '' : 's'} into categories`);
    await load({ quiet: true });
  } else {
    sortRounds = 3; // off, paused or failing: don't keep asking during this visit
    if (lastData?.categories && result) lastData.categories.aiPaused = result.paused;
    renderCategories(lastData, false);
  }
}

function renderMerchants(data) {
  const list = $('#merchantList');
  list.innerHTML = data.topMerchants.length
    ? data.topMerchants.map((m, i) => `<div class="merchant"><span class="rank">${i + 1}</span><span class="merchant-name"><b>${esc(m.merchant)}</b><small>${categoryTag({ ...m, kind: 'debit' })}${m.count} payment${m.count === 1 ? '' : 's'}</small></span><strong>${esc(moneyRound(m.spentPaise))}</strong></div>`).join('')
    : empty('No spending recorded this month yet.');
  rise(list, animateNext);
}

// Where an account's balance comes from: "statement to 30 Nov + 3 SMS" or "SMS, 5 Dec 10:12".
function balanceBasis(a) {
  if (a.card) return `credit card · from ${a.fromStatements ? 'statement emails' : 'email alerts'}`;
  if (a.bank === 'Cash') {
    if (a.balanceSource !== 'set') return 'payments you added by hand · no balance kept';
    return `counted ${when(a.balanceAt)}${a.sinceBalance ? ` · ${a.sinceBalance} change${a.sinceBalance === 1 ? '' : 's'} since` : ''}${a.balancePaise < 0 ? ' · below zero: count it again' : ''}`;
  }
  if (a.balancePaise === null) return 'no balance yet';
  const since = a.sinceBalance ? ` + ${a.sinceBalance} SMS since` : '';
  return a.balanceSource === 'statement' ? `statement to ${shortDate(a.balanceAt)}${since}` : `SMS balance, ${when(a.balanceAt)}${since}`;
}

// The short line under a card's amount owed: where the figure comes from.
function cardBasis(c) {
  if (!c || c.owedPaise === null) return 'Owed shows after a payment, a limit alert or a statement';
  if (c.basis === 'alert') return `From the ${shortDate(c.asOf)} alert, plus later activity`;
  if (c.basis === 'statement') {
    const st = c.statement;
    const due = st.dueDate && st.totalDuePaise > c.paidPaise ? ` · pay by ${shortDate(`${st.dueDate}T12:00:00+05:30`)}` : '';
    return `${st.month ? `${st.month} statement` : 'Statement'} ${moneyRound(st.totalDuePaise)}${c.paidPaise ? ` − ${moneyRound(c.paidPaise)} paid` : ''} + spends since${due}`;
  }
  return `Spends since ${shortDate(c.since)} − ${moneyRound(c.paidPaise)} paid${c.lastPaymentAt ? ` (last ${shortDate(c.lastPaymentAt)})` : ''}`;
}

const issuerTint = (bank) => {
  const key = bank.toLowerCase().split(/\s+/)[0];
  return ['sbi', 'axis', 'icici', 'hdfc', 'rbl'].includes(key) ? key : 'other';
};

// Bank logos (public/banks); other banks keep their initial.
const LOGOS = { hdfc: '/banks/hdfc.svg', icici: '/banks/icici.png', sbi: '/banks/sbi.svg', axis: '/banks/axis.svg', rbl: '/banks/rbl.svg' };
const bankMark = (bank) => {
  const key = issuerTint(bank);
  return LOGOS[key] ? `<span class="bank-icon logo"><img src="${LOGOS[key]}" alt="" /></span>` : `<span class="bank-icon tint-${key}">${esc(bank[0])}</span>`;
};

// A wallet: one card per issuer, one open at a time and the rest as slim strips showing what's owed.
function renderCards(data) {
  const cards = data.cards ?? [];
  const issuers = new Map();
  for (const a of data.accounts.filter((x) => x.card)) {
    const group = issuers.get(a.bank) ?? { bank: a.bank, hints: [], spentPaise: 0 };
    if (a.accountHint) group.hints.push(a.accountHint);
    group.spentPaise += a.spentPaise;
    issuers.set(a.bank, group);
  }
  const groups = [...issuers.values()];
  if (!groups.some((g) => g.bank === activeIssuer)) activeIssuer = groups[0]?.bank ?? null;
  const stack = $('#cardStack');
  stack.innerHTML = groups.length ? groups.map((g, i) => {
    const c = cards.find((x) => x.issuer === g.bank);
    const owed = c?.owedPaise ?? null;
    const limit = c?.limitPaise ?? null;
    const used = owed !== null && limit ? Math.min(100, (owed / limit) * 100) : 0;
    const available = c?.availablePaise ?? (owed !== null && limit !== null ? Math.max(limit - owed, 0) : null);
    const limitLine = limit === null ? 'Limit not set (CARD_LIMITS)' : `${available !== null ? `${moneyRound(available)} available of ` : 'Limit '}${moneyRound(limit)}`;
    const on = g.bank === activeIssuer;
    return `<article class="credit-card tint-${issuerTint(g.bank)}${on ? ' active' : ''}" tabindex="0" role="button" aria-expanded="${on}" data-issuer="${esc(g.bank)}"><i class="sweep" aria-hidden="true"></i>`
      + `<header><span class="card-id${LOGOS[issuerTint(g.bank)] ? ' has-logo' : ''}">${LOGOS[issuerTint(g.bank)] ? `<span class="card-logo"><img src="${LOGOS[issuerTint(g.bank)]}" alt="" /></span>` : ''}<b>${esc(g.bank.replace(/\s*Card$/i, ''))}</b><span class="digits">${esc(g.hints.map((h) => `••${h}`).join(' '))}</span></span><span class="peek">${owed === null ? '' : esc(money(owed))}</span></header>`
      + `<div class="card-body"><div class="owed-row"><div><p class="owed-label">Amount owed</p><p class="owed figure" data-owed="${owed ?? ''}">${owed === null ? '—' : esc(money(owed))}</p></div>`
      + `<div class="month-spend"><small>This month</small><b>${esc(moneyRound(g.spentPaise))}</b></div></div>`
      + `<div class="limit-bar"><span data-grow data-pct="${used.toFixed(2)}" data-delay="${450 + i * 80}"></span></div>`
      + `<p class="limit-line"><span>${esc(limitLine)}</span>${limit ? `<span>${Math.round(used)}% used</span>` : ''}</p>`
      + `<small class="basis">${esc(cardBasis(c))}</small></div></article>`;
  }).join('') : empty('Cards appear after their first alert or statement email.');
  grow(stack, animateNext);
  stack.querySelectorAll('.owed[data-owed]').forEach((el) => { if (el.dataset.owed) figure(el, Number(el.dataset.owed), money); });
  const unassigned = cards[0]?.unassignedPaise;
  $('#cardNote').textContent = unassigned ? `${moneyRound(unassigned)} of card payments (e.g. CRED) couldn't be matched to a card.` : '';
}

function openCard(card) {
  if (!card || card.classList.contains('active')) return;
  activeIssuer = card.dataset.issuer;
  $('#cardStack').querySelectorAll('.credit-card').forEach((c) => {
    const on = c === card;
    c.classList.toggle('active', on);
    c.setAttribute('aria-expanded', String(on));
    if (!on) ['--rx', '--ry'].forEach((v) => c.style.removeProperty(v));
  });
  const bar = card.querySelector('.limit-bar span');
  if (bar && !calm()) bar.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 900, delay: 180, easing: EASE, fill: 'backwards' });
}

function renderAccounts(data) {
  renderCards(data);
  const banks = data.accounts.filter((a) => !a.card);
  const list = $('#accountsList');
  list.innerHTML = banks.length
    ? banks.map((a) => `<div class="account-row">${bankMark(a.bank)}<span class="account-name"><b>${esc(accountName(a))}</b><small>This month −${esc(moneyRound(a.spentPaise))} · +${esc(moneyRound(a.receivedPaise))}</small><small>${esc(balanceBasis(a))}</small></span><strong>${a.balancePaise !== null ? esc(money(a.balancePaise)) : '—'}</strong></div>`).join('')
    : empty('Accounts appear here after their first SMS alert or bank statement.');
  $('#cashOpen').textContent = data.cashKept ? 'Recount cash' : 'Set cash in hand';
  rise(list, animateNext);
}

// Ids a note can hang on (the same shapes as lib/categories.js PAYMENT_ID).
const PAYMENT_ID = /^(?:[a-f0-9]{64}|manual:[a-f0-9]{16}|statement:[A-Za-z0-9 :.\-]{1,80})$/;
const noteLine = (t) => (t.note || t.tags?.length
  ? `<small class="tx-note">${t.note ? `<span>${esc(t.note)}</span>` : ''}${(t.tags ?? []).map((tag) => `<button type="button" class="tag-chip" data-tag="${esc(tag)}" title="Show payments tagged ${esc(tag)}">#${esc(tag)}</button>`).join('')}</small>`
  : '');
const transactionRow = (t) => `<div class="transaction-row"><span class="transaction-icon ${t.kind === 'credit' ? 'in' : t.card ? 'card' : 'out'}">${t.kind === 'credit' ? '↙' : '↗'}</span><span class="transaction-name"><b>${t.id && PAYMENT_ID.test(t.id) ? `<button type="button" class="tx-name" data-tx-note="${esc(t.id)}" title="Add a note or tags">${esc(t.merchant)}</button>` : esc(t.merchant)}</b><small${t.manualId ? ' class="wrap"' : ''}>${categoryTag(t)}${esc(t.fromStatement ? `${shortDate(t.receivedAt)} · from statement` : when(t.receivedAt))} · ${esc(accountName(t))}${t.aiRead ? ' · <span class="ai-read" title="This SMS was read by AI: check the amount">✦ read by AI</span>' : ''}${t.manualId ? ` · added by you · <button type="button" class="link-button" data-tx-edit="${esc(t.manualId)}">edit</button> · <button type="button" class="link-button" data-tx-remove="${esc(t.manualId)}">remove</button>` : ''}</small>${noteLine(t)}</span><strong class="${t.kind === 'credit' ? 'positive' : t.cardBill || KEPT_APART.has(t.category) ? 'apart' : ''}">${t.kind === 'credit' ? '+' : '−'}${esc(money(t.amountPaise))}</strong></div>`;

// The Transactions panel shows the newest payments as they come with the dashboard. Searching,
// filtering or "Show more" switches it to the full list from the server (lib/list.js), a page at a time.
const LIST_PAGE = 50;
const listState = { rows: null, total: 0, more: false, sums: null, seq: 0 };
let listAccounts = new Map();
const accountKey = (a) => `${a.bank}|${a.accountHint ?? ''}|${a.card ? 1 : 0}`;

function listFilter() {
  const account = listAccounts.get($('#listAccount').value);
  const filter = {
    q: $('#listSearch').value.trim() || undefined,
    month: $('#listMonth').value || undefined,
    category: $('#listCategory').value || undefined,
    kind: $('#listKind').value || undefined,
    tag: $('#listTag').value || undefined,
    account: account ? { bank: account.bank, accountHint: account.accountHint ?? null, card: Boolean(account.card) } : undefined
  };
  return Object.values(filter).some((v) => v !== undefined) ? filter : null;
}

// The choices in the filters come from the data: months that have payments, accounts Kosh knows.
function fillListFilters(data) {
  const keep = (select, html) => { const value = select.value; select.innerHTML = html; if ([...select.options].some((o) => o.value === value)) select.value = value; };
  keep($('#listMonth'), `<option value="">All months</option>${(data.txMonths ?? []).map((ym) => `<option value="${esc(ym)}">${esc(monthName(ym))}</option>`).join('')}`);
  keep($('#listCategory'), `<option value="">All categories</option>${CATEGORIES.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('')}<option value="cardbill">Card bill payments</option>`);
  const accounts = (data.accounts ?? []).filter((a) => !a.fromStatements);
  listAccounts = new Map(accounts.map((a) => [accountKey(a), a]));
  const tags = data.txTags ?? [];
  keep($('#listTag'), `<option value="">All tags</option>${tags.map((tag) => `<option value="${esc(tag)}">#${esc(tag)}</option>`).join('')}`);
  $('#listTag').hidden = !tags.length;
  keep($('#listAccount'), `<option value="">All accounts</option>${accounts.map((a) => `<option value="${esc(accountKey(a))}">${esc(accountName(a))}${a.card ? ' (card)' : ''}</option>`).join('')}`);
}

function drawList(data, { animate = false } = {}) {
  const list = $('#transactionsList');
  const full = listState.rows !== null;
  const rows = full ? listState.rows : data.recent;
  const filter = listFilter();
  ['#listSearch', '#listMonth', '#listCategory', '#listAccount', '#listKind', '#listTag'].forEach((id) => $(id).classList.toggle('on', Boolean($(id).value.trim())));
  let html = rows.length
    ? rows.map(transactionRow).join('')
    : empty(filter ? 'Nothing matches. Try fewer filters or a shorter search.' : 'No transactions yet. They appear here as bank SMS arrive.');
  // Hand-added payments that aren't among the newest (an earlier date, or one a bank statement
  // overrode) still need a way to be removed. Shown with the unfiltered list only.
  const shown = new Set(rows.map((t) => t.manualId).filter(Boolean));
  const older = filter ? [] : (data.manual ?? []).filter((m) => !shown.has(m.id) && !(full && m.counted));
  if (older.length) {
    html += `<div class="subhead"><h3>Added by you</h3></div>${older.map((m) => `<div class="diff-row"><span>${esc(shortDate(m.receivedAt))}</span><span>${esc(m.merchant)} · ${esc(accountName(m))}${m.counted ? '' : ' · not counted: your bank statement covers this date'}</span><strong>${m.kind === 'credit' ? '+' : '−'}${esc(money(m.amountPaise))} · <button type="button" class="link-button" data-tx-edit="${esc(m.id)}">edit</button> · <button type="button" class="link-button" data-tx-remove="${esc(m.id)}">remove</button></strong></div>`).join('')}`;
  }
  list.innerHTML = html;
  const summary = $('#listSummary');
  summary.hidden = !full;
  if (full) {
    const { outPaise, inPaise, spendingPaise } = listState.sums;
    const apart = outPaise - spendingPaise;
    summary.innerHTML = `<span><b>${esc(String(listState.total))}</b> ${listState.total === 1 ? 'transaction' : 'transactions'}${filter ? '' : ' in all'}</span>`
      + (outPaise ? `<span>out <b>−${esc(moneyRound(outPaise))}</b>${apart > 0 && spendingPaise > 0 ? ` (${esc(moneyRound(spendingPaise))} of it spending)` : apart > 0 ? ' (none of it spending)' : ''}</span>` : '')
      + (inPaise ? `<span>in <b class="positive">+${esc(moneyRound(inPaise))}</b></span>` : '')
      + `<button type="button" class="link-button" id="listClear">${filter ? 'Clear filters' : 'Show fewer'}</button>`;
  }
  const more = $('#listMore');
  more.hidden = full ? !listState.more : data.recent.length < 25;
  more.textContent = full && listState.more ? `Show more (${listState.total - listState.rows.length} left)` : 'Show more';
  rise(list, animate);
}

// Fetch the full list for the filters as they stand. `append` adds the next page; otherwise what was
// already loaded is fetched again (after a change elsewhere on the dashboard) or the list starts over.
async function fetchList({ append = false, keep = false } = {}) {
  const seq = ++listState.seq;
  const loaded = listState.rows?.length ?? 0;
  const list = $('#transactionsList');
  list.classList.add('busy');
  try {
    const result = await postDashboard({ action: 'transactions', ...(listFilter() ?? {}), offset: append ? loaded : 0, limit: append ? LIST_PAGE : keep ? Math.max(LIST_PAGE, loaded) : LIST_PAGE });
    if (!result || seq !== listState.seq) return;
    listState.rows = append ? [...(listState.rows ?? []), ...result.rows] : result.rows;
    listState.total = result.total;
    listState.more = listState.rows.length < result.total;
    listState.sums = { outPaise: result.outPaise, inPaise: result.inPaise, spendingPaise: result.spendingPaise };
    const top = list.scrollTop;
    drawList(lastData);
    list.scrollTop = append || keep ? top : 0;
  } catch (err) {
    if (seq === listState.seq) toast(err.message);
  } finally {
    if (seq === listState.seq) list.classList.remove('busy');
  }
}

function renderActivity(data) {
  fillListFilters(data);
  if (listState.rows !== null) { drawList(data); fetchList({ keep: true }); return; }
  drawList(data, { animate: animateNext });
}

// --- Portfolio --------------------------------------------------------------------------------

// --- Subscriptions and alerts ------------------------------------------------------------------
const CADENCE = { monthly: 'Monthly', quarterly: 'Every 3 months', yearly: 'Yearly' };
const initials = (name) => String(name ?? '?').replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
const txWhere = (t) => accountName(t);
const ymdDate = (ymd) => shortDate(`${ymd}T12:00:00+05:30`); // adds the year when it isn't this one
function alertText(a) {
  const m = esc(a.tx.merchant);
  if (a.type === 'new') return [`New ${a.cadence === 'monthly' ? 'monthly' : a.cadence === 'yearly' ? 'yearly' : 'quarterly'} charge`, `${m} · ${esc(money(a.tx.amountPaise))} on ${esc(txWhere(a.tx))}, first on ${esc(shortDate(a.firstAt))}`];
  if (a.type === 'price') return ['Price went up', `${m} · ${esc(money(a.fromPaise))} → ${esc(money(a.toPaise))} (+${Math.round((a.toPaise / a.fromPaise - 1) * 100)}%)`];
  if (a.type === 'duplicate') return ['Charged twice?', `${m} · ${esc(money(a.tx.amountPaise))} twice within minutes on ${esc(txWhere(a.tx))}`];
  return ['Bigger than usual', `${m} · ${esc(money(a.tx.amountPaise))}, usually about ${esc(moneyRound(a.usualPaise))}`];
}
const ALERT_ICON = { new: '✦', price: '↑', duplicate: '⧉', big: '!' };

function renderWatch(data) {
  const w = data.watch;
  if (!w) return;
  $('#watchTotal').innerHTML = w.subscriptions.length ? `<b class="figure">${esc(moneyRound(w.monthlyPaise))}</b><span>a month</span>` : '';
  $('#watchAlerts').innerHTML = w.alerts.map((a) => {
    const [title, detail] = alertText(a);
    return `<div class="watch-alert ${a.type}"><span class="watch-icon" aria-hidden="true">${ALERT_ICON[a.type]}</span><span class="watch-alert-text"><b>${esc(title)}</b><small>${detail} · ${esc(shortDate(a.at))}</small></span><button class="watch-hide" data-hide="${esc(a.id)}" title="Hide this alert" aria-label="Hide this alert">✕</button></div>`;
  }).join('');
  $('#watchList').innerHTML = w.subscriptions.length ? w.subscriptions.map((sub) => {
    const was = sub.change && sub.change.toPaise !== sub.change.fromPaise ? ` · was ${moneyRound(sub.change.fromPaise)}` : '';
    return `<div class="watch-row"><span class="monogram">${esc(initials(sub.merchant))}</span><span class="watch-name"><b>${esc(sub.merchant)}</b><small>${esc(CADENCE[sub.cadence])} · next around ${esc(ymdDate(sub.nextDate))} · ${esc(accountName(sub))}</small></span><span class="watch-amount"><b class="figure">${esc(money(sub.amountPaise))}</b><small>${sub.count} charges${esc(was)}</small></span><button class="watch-hide" data-hide="${esc(sub.id)}" title="Not a subscription" aria-label="Not a subscription: hide ${esc(sub.merchant)}">✕</button></div>`;
  }).join('') : empty('Repeating charges show up here once the same amount goes to a merchant two or three months running.');
  rise($('#watchList'), animateNext);
  $('#watchNote').innerHTML = w.hidden ? `${w.hidden} hidden · <button class="link-button" data-unhide>Show again</button>` : '';
}

async function hideWatch(id) {
  const w = lastData?.watch;
  if (!w) return;
  const sub = w.subscriptions.find((s) => s.id === id);
  w.subscriptions = w.subscriptions.filter((s) => s.id !== id);
  w.alerts = w.alerts.filter((a) => a.id !== id && a.subscription !== id);
  w.monthlyPaise = w.subscriptions.reduce((s, x) => s + x.monthlyPaise, 0);
  w.hidden += 1;
  renderWatch(lastData);
  try {
    const response = await fetch('/api/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'hide', id }) });
    if (!response.ok) throw new Error();
    toast(sub ? `${sub.merchant} won't be listed as a subscription.` : 'Alert hidden.');
  } catch {
    toast("Couldn't hide that. Try again.");
    load({ quiet: true });
  }
}

$('#watch').addEventListener('click', async (event) => {
  const hideButton = event.target.closest('[data-hide]');
  if (hideButton) { hideWatch(hideButton.dataset.hide); return; }
  if (event.target.closest('[data-unhide]')) {
    try {
      const response = await fetch('/api/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'unhide' }) });
      if (!response.ok) throw new Error();
      await load({ quiet: true });
    } catch { toast("Couldn't do that. Try again."); }
  }
});

const units = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 });
const price = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 4 });
const pct = (ratio) => `${(ratio * 100).toFixed(Math.abs(ratio) < 0.1 ? 2 : 1)}%`;
const signed = (paise) => `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${moneyRound(Math.abs(paise))}`;
const tone = (paise) => (paise > 0 ? 'positive' : paise < 0 ? 'warning' : '');
const signedPct = (ratio) => `${ratio > 0 ? '+' : ratio < 0 ? '−' : ''}${pct(Math.abs(ratio))}`;
const xirrText = (h) => (h.xirr !== null && h.xirr !== undefined ? signedPct(h.xirr) : h.xirrNew ? 'new' : '—');
const xirrHint = (h) => (h.xirr !== null && h.xirr !== undefined ? 'Annualised return from your purchase dates'
  : h.xirrNew ? 'Held under a month: too soon for a yearly rate' : 'Needs the date and price of every purchase');
const dayLabel = (isoDate) => (isoDate ? new Date(`${isoDate}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—');

// "Parag Parikh Flexi Cap Fund" -> "PP"; shares use their ticker.
const monogram = (h) => (h.kind === 'stock' || h.kind === 'etf') && h.detail
  ? h.detail.slice(0, 4)
  : String(h.name).split(/[\s-]+/).filter((w) => /^[A-Za-z]/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '•';
const qtyLabel = (h) => `${units.format(h.units)} ${h.kind === 'stock' ? 'shares' : 'units'}`;
const editButton = (h, label = '✎') => `<button class="remove-holding" data-edit-holding="${esc(h.isin)}" data-symbol="${esc(h.symbol || h.isin)}" data-units="${esc(h.units)}" title="Set units or buy price" aria-label="Edit ${esc(h.name)}">${label}</button>`;

function renderSync(p) {
  const s = p.sync;
  const line = $('#syncLine');
  if (!s?.lastSyncAt) {
    line.innerHTML = '<b>Automatic sync is off.</b> Add the Gmail script so CDSL emails update your holdings (README → “Automatic demat sync from Gmail”).';
    return;
  }
  const parts = [`⟳ Synced from your CDSL emails · checked ${esc(when(s.lastSyncAt))}`];
  if (s.transactions) parts.push(`${s.transactions} transaction${s.transactions === 1 ? '' : 's'} since ${esc(shortDate(s.firstTransactionAt))}`);
  if (p.dematCas) parts.push(`checked against your CDSL CAS of ${esc(dayLabel(p.dematCas.asOf))}`);
  if (s.unparsedEmails) parts.push(`<span class="warning">${s.unparsedEmails} email${s.unparsedEmails === 1 ? '' : 's'} couldn't be read</span>`);
  line.innerHTML = parts.join(' · ');
}

function renderPortfolioEmpty(p) {
  countTo($('#portfolioValue'), null);
  $('#portfolioValue').textContent = p?.sync?.lastSyncAt ? 'No holdings yet' : 'Not set up yet';
  $('#portfolioTrend').textContent = '';
  $('#portfolioStats').innerHTML = '';
  $('#allocationBar').innerHTML = '';
  $('#allocationLegend').innerHTML = '';
  $('#holdingsList').innerHTML = `<ol class="setup-steps"><li><b>Automatic:</b> the Gmail script forwards CDSL's “Transactions In Your Demat Account” emails. Every mutual fund and share credited to or debited from your demat account (Groww included) updates here the same evening, with fund costs worked out from the official NAV.</li><li><b>Missing something older than your emails?</b> Use “Set holding”. For funds outside demat, upload a CAS.</li></ol>`;
  $('#portfolioNote').innerHTML = '';
}

function renderPortfolio(p) {
  renderSync(p);
  if (!p.hasHoldings && !p.needsFix?.length) return renderPortfolioEmpty(p);
  const { totals } = p;
  countTo($('#portfolioValue'), totals.valuePaise, moneyRound);

  const trend = $('#portfolioTrend');
  if (totals.dayChangePaise === null) {
    trend.className = 'trend';
    trend.textContent = totals.asOf ? `Valued at prices as of ${dayLabel(totals.asOf)}` : '';
  } else {
    trend.className = `trend ${tone(totals.dayChangePaise)}`;
    const dayPct = totals.dayChangePct === null ? '' : ` (${signedPct(totals.dayChangePct)})`;
    trend.innerHTML = `<b>${esc(signed(totals.dayChangePaise))}${esc(dayPct)}</b> <span>on the latest trading day · prices as of ${esc(dayLabel(totals.asOf))}</span>`;
  }

  const stats = [['Invested', totals.investedPaise ? moneyRound(totals.investedPaise) : '—', '']];
  if (totals.gainPct !== null) stats.push(['Total gain', `${signed(totals.gainPaise)} · ${pct(totals.gainPct)}`, tone(totals.gainPaise)]);
  if (totals.xirr !== null) stats.push([totals.xirrCoverage < 0.995 ? `XIRR · ${pct(totals.xirrCoverage)} of value` : 'XIRR', signedPct(totals.xirr), tone(totals.xirr)]);
  stats.push(['Holdings', String(p.holdings.length), '']);
  $('#portfolioStats').innerHTML = stats.map(([label, value, cls]) => `<div><span>${esc(label)}</span><strong class="${cls}">${esc(value)}</strong></div>`).join('');

  const total = p.categories.reduce((s, c) => s + c.valuePaise, 0) || 1;
  $('#allocationBar').innerHTML = p.categories.map((c, i) => `<span class="cat-${i % 4}" data-grow data-delay="${200 + i * 90}" data-pct="${((c.valuePaise / total) * 100).toFixed(2)}" title="${esc(c.label)}"></span>`).join('');
  grow($('#allocationBar'), animatePortfolio);
  $('#allocationLegend').innerHTML = p.categories.map((c, i) => `<span><i class="cat-${i % 4}"></i>${esc(c.label)} <b>${esc(pct(c.valuePaise / total))}</b></span>`).join('');

  const head = '<div class="holding-head" aria-hidden="true"><span>Holding</span><span>1 day</span><span>XIRR</span><span>Value · gain</span></div>';
  $('#holdingsList').innerHTML = head + p.holdings.map((h) => {
    const at = h.price === null ? 'no price yet' : `${h.kind === 'fund' ? 'NAV' : 'close'} ${price.format(h.price)} · ${dayLabel(h.priceDate)}${h.live ? '' : ' (statement)'}`;
    const gain = h.gainPaise === null
      ? (h.source === 'demat' && h.kind !== 'fund' ? '<small>add buy price for gain</small>' : '')
      : `<small class="${tone(h.gainPaise)}">${esc(signed(h.gainPaise))}${h.investedPaise ? ` · ${esc(pct(h.gainPaise / h.investedPaise))}` : ''}</small>`;
    const edited = h.edited ? ` · <button class="link-button" data-reset-holding="${esc(h.isin)}">edited, undo</button>` : '';
    const detail = [h.detail, qtyLabel(h), at].filter(Boolean).map(esc).join(' · ');
    const action = h.source === 'demat' ? editButton({ ...h, symbol: h.kind === 'fund' ? h.isin : h.detail }) : '';
    const day = h.dayChangePaise === null
      ? '<span class="holding-cell"><i>1 day</i><b>—</b></span>'
      : `<span class="holding-cell ${tone(h.dayChangePaise)}"><i>1 day</i><b>${esc(signed(h.dayChangePaise))}</b><small>${esc(signedPct(h.dayChangePct ?? 0))}</small></span>`;
    const rate = `<span class="holding-cell ${h.xirr ? tone(h.xirr) : ''}" title="${esc(xirrHint(h))}"><i>XIRR</i><b>${esc(xirrText(h))}</b></span>`;
    return `<div class="fund-row holding-row"><span class="holding-name"><i class="monogram">${esc(monogram(h))}</i><span><b>${esc(h.name)}</b><small>${detail}${edited}</small></span></span>${day}${rate}<span class="holding-figures"><strong>${h.valuePaise === null ? '—' : esc(moneyRound(h.valuePaise))}</strong>${gain}</span><span class="holding-action">${action}</span></div>`;
  }).join('');

  const notes = [];
  for (const h of p.needsFix ?? []) notes.push(`<span class="warning">${esc(h.name)}: your emails show more sold than bought, so it's left out.</span> ${editButton({ ...h, units: 0 }, 'Set units')}`);
  if (p.funds) notes.push(`Non-demat funds from your CAS up to ${esc(dayLabel(p.funds.statementTo))}. <button class="link-button" data-action="remove-funds">Remove</button>`);
  if (totals.costCoverage < 1 && totals.gainPct !== null) notes.push('Gain counts only holdings with a known cost.');
  if (p.priceChecks.funds?.ok === false || p.priceChecks.stocks?.ok === false) notes.push('The latest price download failed; showing the last known prices.');
  $('#portfolioNote').innerHTML = notes.join('<br />');
  renderCasCheck(p.dematCas);
  rise($('#holdingsList'), animatePortfolio, 13);
  animatePortfolio = false;
}

// "GROWW INVEST TECH PRIVATE LIMITED" -> "Groww Invest Tech"
const ACRONYMS = new Set(['ICICI', 'HDFC', 'SBI', 'IDFC', 'HSBC', 'NSDL', 'CDSL']);
const dpName = (dp) => String(dp ?? 'Unknown broker').replace(/\b(PRIVATE|PVT\.?)?\s*(LIMITED|LTD\.?)$/i, '').trim().split(/\s+/)
  .map((w) => (ACRONYMS.has(w.toUpperCase()) ? w.toUpperCase() : w.charAt(0) + w.slice(1).toLowerCase())).join(' ');

// The monthly CDSL CAS vs the CDSL emails, as on the CAS date.
function renderCasCheck(c) {
  const box = $('#casCheck');
  if (!c) { box.innerHTML = ''; return; }
  const status = c.differences.length
    ? `<span class="status warning">${c.differences.length} difference${c.differences.length === 1 ? '' : 's'}</span>`
    : '<span class="status positive">matches your emails</span>';
  const facts = c.accounts.filter((a) => a.holdings).map((a) => `${dpName(a.dp)} (${a.depository}) ${moneyRound(a.valuePaise)}`);
  const parts = [];
  if (c.differences.length) {
    parts.push(`<h4>Units in your emails vs the CAS · the CAS is used</h4>${c.differences.map((d) => diffRow(d.isin.slice(0, 3) === 'INE' ? 'Share' : 'Fund', d.name, `emails ${units.format(d.emailUnits)} · CAS ${units.format(d.casUnits)}`)).join('')}`);
    parts.push(`<p class="muted">Emails often miss holdings bought before your email history starts. Transactions after ${esc(dayLabel(c.asOf))} still update these from your CDSL emails.</p>`);
  } else {
    parts.push('<p class="muted">Every holding in the CAS matches the units your CDSL emails add up to.</p>');
  }
  if (c.warnings.length) parts.push(`<p class="warning">Check this CAS: ${esc(c.warnings.join('; '))}.</p>`);
  box.innerHTML = `<details class="statement cas"${c.differences.length ? ' open' : ''}><summary><span class="bank-icon">C</span><span class="statement-title"><b>CDSL CAS · as on ${esc(new Date(`${c.asOf}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' }))}</b><small>${esc(facts.join(' · ') || 'No holdings')}</small></span>${status}</summary><div class="statement-body">${parts.join('')}</div></details>`;
}

async function loadPortfolio() {
  try {
    const response = await fetch('/api/portfolio', { headers: { Accept: 'application/json' } });
    if (response.status === 401) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    renderPortfolio(data);
    intlState.held = new Set((data.holdings ?? []).map((h) => h.isin).filter(Boolean));
    renderIntl();
    worthState.investments = data.hasHoldings ? data.totals.valuePaise : 0;
    renderNetWorth();
    renderGoals();
    if (data.holdings?.some((h) => h.kind === 'fund')) { loadScan(); loadTax(); } else { $('#scan').hidden = true; $('#tax').hidden = true; }
  } catch {
    worthState.investments = null;
    renderNetWorth();
    renderGoals();
    countTo($('#portfolioValue'), null);
    $('#portfolioNote').textContent = "Couldn't load your portfolio. Try Refresh.";
  } finally {
    $('#portfolio').classList.remove('is-loading');
  }
}

// --- International funds ------------------------------------------------------------------------
// Which overseas funds accept a lumpsum or a SIP today (lib/intl.js). A status list, not a suggestion.
const intlState = { data: null, held: new Set() };
const INTL_RECENT_DAYS = 14;
const houseMark = (f) => {
  const words = String(f.house || f.name).split(/\s+/).filter((w) => /^[A-Za-z]/.test(w));
  return (words.length > 1 ? words.slice(0, 2).map((w) => w[0]).join('') : (words[0] ?? '•').slice(0, 2)).toUpperCase();
};
const intlWay = (label, on, maxPaise) => (on
  ? `<i class="tag open">${label} ${maxPaise ? `up to ${esc(moneyRound(maxPaise))}` : 'open'}</i>`
  : `<i class="tag shut">${label} closed</i>`);
function intlRow(f, { showClosed = false } = {}) {
  const open = f.lump || f.sip;
  const recent = f.changedOn && daysFromToday(f.changedOn) >= -INTL_RECENT_DAYS;
  const mins = [f.lump ? f.lumpMinPaise : null, f.sip ? f.sipMinPaise : null].filter(Boolean);
  const facts = [esc(f.region)];
  if (mins.length) facts.push(`from ${esc(moneyRound(Math.min(...mins)))}`);
  if (f.expensePct) facts.push(`${esc(f.expensePct.toFixed(2))}% a year`);
  if (f.isin && intlState.held.has(f.isin)) facts.push('<em>in your portfolio</em>');
  const tags = [];
  if (recent) tags.push(`<i class="tag new">${esc(f.change)} ${esc(dayLabel(f.changedOn))}</i>`);
  if (open) tags.push(intlWay('Lumpsum', f.lump, f.lumpMaxPaise), intlWay('SIP', f.sip, f.sipMaxPaise));
  else if (showClosed) tags.push('<i class="tag shut">Closed to new money</i>');
  const star = `<button type="button" class="intl-star" data-intl-star="${esc(f.code)}" aria-pressed="${f.watched ? 'true' : 'false'}" title="${f.watched ? 'Stop watching' : 'Watch this fund: it moves to the top and alerts are about your watched funds'}" aria-label="${f.watched ? 'Stop watching' : 'Watch'} ${esc(f.name)}">${f.watched ? '★' : '☆'}</button>`;
  return `<div class="intl-row"><span class="monogram">${esc(houseMark(f))}</span><span class="intl-name"><b>${esc(f.name)}</b><small>${facts.join(' · ')}</small></span>${star}<span class="intl-ways">${tags.join('')}</span></div>`;
}

// An overseas ETF: its exchange price against the NAV, since it can be bought when the funds are closed
// but often costs more than its holdings are worth.
const rupee2 = (n) => `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function etfRow(e) {
  const p = e.premiumPct;
  const tag = p >= 2 ? `<i class="tag warning">${esc(p.toFixed(1))}% above NAV</i>` : p <= -2 ? `<i class="tag open">${esc(Math.abs(p).toFixed(1))}% below NAV</i>` : '<i class="tag">close to NAV</i>';
  return `<div class="intl-row"><span class="monogram">${esc(houseMark(e))}</span><span class="intl-name"><b>${esc(e.name)}</b><small>${esc(e.symbol)} · price ${esc(rupee2(e.close))} (${esc(dayLabel(e.closeDate))}) · NAV ${esc(rupee2(e.nav))} (${esc(dayLabel(e.navDate))})</small></span><span class="intl-ways">${tag}</span></div>`;
}

// What opened or closed in the last week, newest first: the reason to glance at this panel every day.
const INTL_NEWS_DAYS = 7;
const INTL_VERB = { opened: 'Opened', closed: 'Closed', changed: 'Changed' };
function intlNews(d) {
  const recent = d.funds.filter((f) => f.changedOn && daysFromToday(f.changedOn) >= -INTL_NEWS_DAYS)
    .sort((a, b) => (a.changedOn < b.changedOn ? 1 : a.changedOn > b.changedOn ? -1 : (a.change === 'opened' ? -1 : 1) - (b.change === 'opened' ? -1 : 1)));
  if (recent.length) {
    const shown = recent.slice(0, 4).map((f) => `<p class="${esc(f.change)}"><b>${esc(INTL_VERB[f.change] ?? 'Changed')} ${esc(dayLabel(f.changedOn))}</b><span>${esc(f.name)}</span></p>`).join('');
    return shown + (recent.length > 4 ? `<p class="quiet">and ${esc(recent.length - 4)} more this week</p>` : '');
  }
  if (!d.watchingSince) return '';
  const young = daysFromToday(d.watchingSince) > -INTL_NEWS_DAYS;
  return `<p class="quiet">${young ? `Nothing has opened or closed since Kosh started watching on ${esc(dayLabel(d.watchingSince))}.` : 'Nothing has opened or closed in the last 7 days.'}</p>`;
}

function renderIntl() {
  const d = intlState.data;
  if (!d) return;
  const fold = $('#intlClosedFold');
  $('#intlChip').hidden = !d.hasData;
  if (!d.hasData) {
    $('#intlNews').innerHTML = '';
    $('#intlSplit').innerHTML = '';
    $('#intlTotal').innerHTML = '';
    $('#intlOpen').innerHTML = empty("Couldn't check which funds are open just now. Try Refresh in a while.");
    $('#intlEtfs').innerHTML = '';
    fold.hidden = true;
    $('#intlNote').textContent = '';
    return;
  }
  const open = d.funds.filter((f) => f.lump || f.sip);
  const watched = d.funds.filter((f) => f.watched);
  const others = open.filter((f) => !f.watched);
  const closed = d.funds.filter((f) => !f.lump && !f.sip && !f.watched);
  $('#intlTotal').innerHTML = `<b class="figure">${esc(open.length)}</b><span>of ${esc(d.total)} open</span>`;
  const fresh = open.filter((f) => f.change === 'opened' && f.changedOn && daysFromToday(f.changedOn) >= -2).length;
  $('#intlChipText').textContent = `${open.length} international fund${open.length === 1 ? '' : 's'} open${fresh ? ` · ${fresh} new` : ''}`;
  $('#intlNews').innerHTML = intlNews(d);
  $('#intlSplit').innerHTML = open.length ? `<span><b class="figure">${esc(open.filter((f) => f.lump).length)}</b> take a lumpsum</span><span><b class="figure">${esc(open.filter((f) => f.sip).length)}</b> take a SIP</span>` : '';
  const watchGroup = watched.length ? `<div class="subhead first"><h3>★ Watching <span>${esc(watched.length)}</span></h3></div>${watched.map((f) => intlRow(f, { showClosed: true })).join('')}` : '';
  const openGroup = others.length ? `${watched.length ? '<div class="subhead"><h3>Also open</h3></div>' : ''}${others.map((f) => intlRow(f)).join('')}` : watched.length ? '' : empty('No international fund is taking new money right now.');
  $('#intlOpen').innerHTML = watchGroup + openGroup;
  const etfs = d.etfs ?? [];
  $('#intlEtfs').innerHTML = etfs.length ? `<div class="subhead"><h3>On the exchange · ETFs <span>${esc(etfs.length)}</span></h3></div>${etfs.map(etfRow).join('')}<p class="fine-print">ETFs can be bought on the exchange even when funds are closed, but the price can run well above what the holdings are worth (the NAV). The NAV is usually a day older than the price, so a point or two either way is normal.</p>` : d.etfsFailed ? '<div class="subhead"><h3>On the exchange · ETFs</h3></div><p class="fine-print">Couldn’t fetch ETF prices just now. Kosh tries again in half an hour.</p>' : '';
  fold.hidden = !closed.length;
  $('#intlClosedSummary').textContent = `Closed right now (${closed.length})`;
  $('#intlClosed').innerHTML = closed.map((f) => intlRow(f)).join('');
  $('#intlNote').textContent = `${d.failed ? "Couldn't refresh just now, so this is the last check. " : ''}Last checked ${when(d.checkedAt).replace(/^[TY]/, (c) => c.toLowerCase())}, from Kuvera's public fund data for each fund's direct growth plan. Fund houses stop and restart purchases as their overseas limit fills, sometimes within a day, and apps can differ, so confirm in your app before you invest. “Up to” is the largest single purchase accepted. Star a fund to keep it at the top; once you star any, WhatsApp and email alerts are only about starred funds. This is a status list, not a suggestion to buy.`;
}

// Star or unstar a fund. The list updates at once and goes back if saving fails.
$('#intl').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-intl-star]');
  const fund = button && intlState.data?.funds.find((f) => f.code === button.dataset.intlStar);
  if (!fund) return;
  fund.watched = !fund.watched;
  renderIntl();
  try {
    await postDashboard({ action: 'intl-watch', code: fund.code, on: fund.watched });
  } catch (error) {
    fund.watched = !fund.watched;
    renderIntl();
    toast(error.message);
  }
});

$('#intlChip').addEventListener('click', () => $('#intl').scrollIntoView({ behavior: 'smooth', block: 'start' }));

async function loadIntl() {
  try {
    const response = await fetch('/api/portfolio?intl=1', { headers: { Accept: 'application/json' } });
    if (response.status === 401) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    intlState.data = data;
  } catch {
    intlState.data ??= { hasData: false, funds: [] };
  }
  renderIntl();
}

// --- Fund scan ----------------------------------------------------------------------------------
// Growth of your funds against what you put in (or the same purchases in an index), each fund's
// yearly return against its benchmark, and allocation by asset class and market cap.

const scanState = { data: null, view: 'growth', bench: 'n500', range: 0, years: 3, tab: null, points: [] };
const SCAN_COLOURS = ['sc-0', 'sc-1', 'sc-2', 'sc-3', 'sc-4', 'sc-5'];
const monthYear = (ymd) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, month: 'short', year: '2-digit' });
const fullDay = (ymd) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' });
const rupeesText = (r) => moneyRound(Math.round(r * 100));
const pressed = (group, attr, value) => group.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset[attr] === String(value))));

async function loadScan() {
  $('#scan').hidden = false;
  try {
    const response = await fetch('/api/portfolio?scan=1', { headers: { Accept: 'application/json' } });
    if (response.status === 401) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (!data.hasFunds) { $('#scan').hidden = true; return; }
    scanState.data = data;
    const ids = data.growth?.benchmarks.map((b) => b.id) ?? [];
    if (!ids.includes(scanState.bench)) scanState.bench = ids[0] ?? null;
    renderScan();
  } catch {
    $('#scanCoverage').textContent = "Couldn't build the fund scan. Try Refresh.";
  } finally {
    $('#scan').classList.remove('is-loading');
  }
}

function renderScan() {
  const d = scanState.data;
  const t = d.totals;
  countTo($('#scanValue'), t.valuePaise, (v) => moneyRound(v));
  const trend = $('#scanTrend');
  trend.className = `trend ${tone(t.gainPaise)}`;
  trend.innerHTML = t.gainPct === null ? '' : `<b>${esc(signed(t.gainPaise))} · ${esc(signedPct(t.gainPct))}</b> <span>returns${t.costCoverage < 0.995 ? ` on ${esc(pct(t.costCoverage))} of value with a known cost` : ''}</span>`;
  renderScanChart();
  renderScanFunds();
  renderScanSplit('asset', d.asset, assetSentence(d.asset));
  renderScanSplit('cap', d.cap, capSentence(d.cap));
}

function renderScanChart() {
  const { data, view, bench, range } = scanState;
  const g = data.growth;
  const chart = $('#scanChart');
  pressed($('#scanView'), 'view', view);
  pressed($('#scanRange'), 'range', range);
  if (!g?.points.length) {
    chart.innerHTML = empty('The chart needs your funds’ purchase history from CDSL emails.');
    $('#scanCompare').innerHTML = '';
    $('#scanBench').hidden = true;
    $('#scanCoverage').textContent = '';
    return;
  }
  const latest = g.points.at(-1).d;
  const from = range ? new Date(Date.parse(`${latest}T00:00:00Z`) - range * 864e5).toISOString().slice(0, 10) : '';
  const pts = g.points.filter((p) => p.d >= from);
  const other = (p) => (view === 'bench' ? p.b[bench] : p.i);
  scanState.points = pts;
  const last = pts.at(-1);
  const benchMeta = g.benchmarks.find((b) => b.id === bench);

  // The two figures above the chart.
  const gain = (value, invested) => (invested ? (value - invested) / invested : null);
  const fig = (label, value, sub, cls) => `<div class="${cls}"><span><i></i>${esc(label)}</span><strong class="figure">${esc(rupeesText(value))}</strong>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const xirrLine = (rate) => (rate === null || rate === undefined ? '' : ` · XIRR ${esc(signedPct(rate))}`);
  $('#scanCompare').innerHTML = view === 'bench' && benchMeta
    ? fig('Your funds', last.v, `Gain ${esc(signedPct(gain(last.v, last.i) ?? 0))}${xirrLine(g.xirr)}`, 'mine') + '<em>vs</em>' + fig(benchMeta.label, last.b[bench], `Gain ${esc(signedPct(gain(last.b[bench], last.i) ?? 0))}${xirrLine(benchMeta.xirr)}`, 'theirs')
    : fig('Fund value', last.v, '', 'mine') + '<em>vs</em>' + fig('Invested', last.i, '', 'theirs dashed');
  const pick = $('#scanBench');
  pick.hidden = view !== 'bench';
  pick.innerHTML = g.benchmarks.map((b) => `<button type="button" data-bench="${esc(b.id)}" aria-pressed="${b.id === bench}">${esc(b.label)}</button>`).join('');

  // Chart: fund value as a filled line, invested (or the benchmark) as a second line.
  const values = pts.flatMap((p) => [p.v, other(p)]);
  const hi = Math.max(...values, 1);
  const lo = range ? Math.min(...values) : 0;
  const pad = (hi - lo) * 0.08 || hi * 0.05;
  const top = hi + pad;
  const bottom = Math.max(0, lo - pad);
  const n = pts.length;
  const x = (i) => (n > 1 ? (i / (n - 1)) * 100 : 50);
  const y = (v) => 38 - ((v - bottom) / (top - bottom || 1)) * 36;
  const mine = pts.map((p, i) => [x(i), y(p.v)]);
  const theirs = pts.map((p, i) => [x(i), y(other(p))]);
  const line = smoothPath(mine);
  const area = n > 1 ? `${line} L100,40 L0,40 Z` : '';
  const ticks = [0, Math.round((n - 1) / 3), Math.round((2 * (n - 1)) / 3), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  chart.innerHTML = '<div class="scan-stage">'
    + `<svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="scanFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="fill-top"></stop><stop offset="1" class="fill-bottom"></stop></linearGradient></defs><path class="daily-area" d="${area}" fill="url(#scanFill)"></path><path class="scan-other${view === 'growth' ? ' dashed' : ''}" d="${smoothPath(theirs)}"></path><path class="daily-line" d="${line}"></path></svg>`
    + '<span class="daily-guide"></span><span class="daily-dot"></span></div>'
    + `<div class="daily-axis">${ticks.map((i) => `<span data-left="${x(i).toFixed(2)}">${esc(monthYear(pts[i].d))}</span>`).join('')}</div>`;
  chart.querySelectorAll('[data-left]').forEach((label) => { label.style.left = `${Math.min(94, Math.max(6, Number(label.dataset.left)))}%`; });
  scanState.xy = mine;
  pointScan(n - 1, true);

  const missing = data.growthMissing ?? [];
  $('#scanCoverage').textContent = [
    data.growthCoverage < 0.995 ? `Chart covers ${pct(data.growthCoverage)} of your fund value: ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} no full purchase history in your CDSL emails.` : '',
    view === 'bench' && g.unavailable?.length ? `${g.unavailable.join(', ')}: index history starts after your first purchase.` : ''
  ].filter(Boolean).join(' ');
}

function pointScan(index, resting = false) {
  const pts = scanState.points;
  const chart = $('#scanChart');
  const dot = chart.querySelector('.daily-dot');
  if (!pts.length || !dot) return;
  const i = Math.max(0, Math.min(index, pts.length - 1));
  const [px, py] = scanState.xy[i];
  dot.style.left = `${px}%`;
  dot.style.top = `${(py / 40) * 100}%`;
  chart.querySelector('.daily-guide').style.left = `${px}%`;
  chart.classList.toggle('scrubbing', !resting);
  const p = pts[i];
  const { view, bench, data } = scanState;
  const otherLabel = view === 'bench' ? data.growth.benchmarks.find((b) => b.id === bench)?.label : 'Invested';
  $('#scanReadout').innerHTML = `${esc(fullDay(p.d))} · <b>${esc(rupeesText(p.v))}</b> <span>${esc(otherLabel ?? '')} ${esc(rupeesText(view === 'bench' ? p.b[bench] : p.i))}</span>`;
}

function scanAt(event) {
  const n = scanState.points.length;
  if (!n) return;
  const box = $('#scanChart .scan-stage')?.getBoundingClientRect();
  if (!box) return;
  pointScan(Math.round(((event.clientX - box.left) / box.width) * (n - 1)));
}

const STATUS = { out: 'Outperform', inline: 'In line', under: 'Underperform' };
function renderScanFunds() {
  const { data, years } = scanState;
  pressed($('#scanPeriod'), 'years', years);
  const compared = data.funds.filter((f) => f.periods[years]?.status);
  const weight = compared.reduce((s, f) => s + f.valuePaise, 0);
  const under = compared.filter((f) => f.periods[years].status === 'under').reduce((s, f) => s + f.valuePaise, 0);
  const span = `${years} year${years === 1 ? '' : 's'}`;
  $('#scanHeadline').innerHTML = compared.length && !under
    ? `None of your funds is underperforming its benchmark over ${span}.`
    : compared.length
    ? `<b>${esc(pct(weight ? under / weight : 0))}</b> of your compared fund value is underperforming its benchmark over ${span}.`
    : `None of your funds has ${years} year${years === 1 ? '' : 's'} of history to compare yet.`;
  const counts = Object.fromEntries(Object.keys(STATUS).map((k) => [k, compared.filter((f) => f.periods[years].status === k).length]));
  if (!scanState.tab || !counts[scanState.tab]) scanState.tab = Object.keys(STATUS).find((k) => counts[k]) ?? 'out';
  $('#scanTabs').innerHTML = Object.entries(STATUS).map(([k, label]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${k === scanState.tab}">${label} <span>${counts[k]}</span></button>`).join('');
  const list = compared.filter((f) => f.periods[years].status === scanState.tab);
  $('#scanFunds').innerHTML = list.length ? list.map((f) => {
    const p = f.periods[years];
    const gap = `${p.diff >= 0 ? '+' : '−'}${Math.abs(p.diff * 100).toFixed(2)}%`;
    const line = p.status === 'out' ? `<b class="positive">Beat</b> ${esc(f.benchmark)} by <b class="positive">${gap}</b>`
      : p.status === 'under' ? `<b class="warning">Trailed</b> ${esc(f.benchmark)} by <b class="warning">${gap}</b>`
        : `In line with ${esc(f.benchmark)} (${gap})`;
    return `<div class="scan-fund"><span class="monogram">${esc(monogram(f))}</span><span class="scan-fund-name"><b>${esc(f.name)}</b><small>${line} · ${esc(f.category)}</small></span><span class="scan-fund-rate"><b class="figure">${esc((p.fund * 100).toFixed(2))}%</b><small>${years}Y CAGR · index ${esc((p.bench * 100).toFixed(2))}%</small></span></div>`;
  }).join('') : empty(`No funds ${STATUS[scanState.tab].toLowerCase()} over ${years} year${years === 1 ? '' : 's'}.`);
  const left = data.funds.filter((f) => !f.periods[years]?.status);
  $('#scanUncompared').textContent = left.length ? `Not compared over ${years}Y: ${left.map((f) => `${f.name} (${f.benchmark ? 'too new' : 'no index benchmark'})`).join(', ')}.` : '';
}

function renderScanSplit(kind, parts, sentence) {
  $(`#${kind}Headline`).textContent = sentence;
  $(`#${kind}Bar`).innerHTML = parts.map((c, i) => `<span class="${SCAN_COLOURS[i % 6]}" data-grow data-delay="${200 + i * 90}" data-pct="${(c.pct * 100).toFixed(2)}" title="${esc(c.label)}"></span>`).join('');
  grow($(`#${kind}Bar`), true);
  $(`#${kind}Legend`).innerHTML = parts.map((c, i) => `<span><i class="${SCAN_COLOURS[i % 6]}"></i>${esc(c.label)} <b>${esc(pct(c.pct))}</b></span>`).join('');
}

const listJoin = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const assetSentence = (parts) => (parts.length ? `Your funds are ${listJoin(parts.map((p) => `${pct(p.pct)} ${p.label.toLowerCase()}`))}.` : '');
function capSentence(parts) {
  const equity = parts.filter((p) => p.label !== 'Other assets');
  if (!equity.length) return 'None of your funds invests in Indian shares.';
  const top = [...equity].sort((a, b) => b.pct - a.pct)[0];
  return top.label === 'Flexi & multi cap' ? 'Most of your equity is in flexi, multi or large & mid cap funds, which pick across company sizes.' : `Your equity leans towards ${top.label.toLowerCase()} companies.`;
}

$('#scanView').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b && scanState.data) { scanState.view = b.dataset.view; renderScanChart(); } });
$('#scanRange').addEventListener('click', (e) => { const b = e.target.closest('[data-range]'); if (b && scanState.data) { scanState.range = Number(b.dataset.range); renderScanChart(); } });
$('#scanBench').addEventListener('click', (e) => { const b = e.target.closest('[data-bench]'); if (b) { scanState.bench = b.dataset.bench; renderScanChart(); } });
$('#scanPeriod').addEventListener('click', (e) => { const b = e.target.closest('[data-years]'); if (b && scanState.data) { scanState.years = Number(b.dataset.years); scanState.tab = null; renderScanFunds(); } });
$('#scanTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) { scanState.tab = b.dataset.tab; renderScanFunds(); } });
$('#scanChart').addEventListener('pointermove', scanAt);
$('#scanChart').addEventListener('pointerdown', scanAt);
$('#scanChart').addEventListener('pointerleave', () => pointScan(scanState.points.length - 1, true));

// --- Tax view ------------------------------------------------------------------------------------
// Long- and short-term gains if you sold today, gains booked this financial year against the yearly
// tax-free limit on long-term equity gains, units turning long-term soon, and ELSS lock-ins.

const TAX_CLASS = { equity: 'Equity', other: 'Non-equity', debt: 'Debt' };
const taxClassLabel = (f) => `${TAX_CLASS[f.taxClass]}${f.sure === false ? '?' : ''}`;
const gainText = (paise) => (paise ? signed(paise) : '₹0');

async function loadTax() {
  $('#tax').hidden = false;
  try {
    const response = await fetch('/api/portfolio?tax=1', { headers: { Accept: 'application/json' } });
    if (response.status === 401) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (!data.hasFunds) { $('#tax').hidden = true; return; }
    renderTax(data);
  } catch {
    $('#taxCoverage').textContent = "Couldn't build the tax view. Try Refresh.";
  } finally {
    $('#tax').classList.remove('is-loading');
  }
}

function renderTax(d) {
  const u = d.unrealised;
  const long = u.equity.longPaise + u.other.longPaise;
  const short = u.equity.shortPaise + u.other.shortPaise + u.debt.shortPaise;
  const value = u.equity.valuePaise + u.other.valuePaise + u.debt.valuePaise;
  $('#taxFy').textContent = `FY ${d.fy.label}`;
  countTo($('#taxGain'), long + short, (v) => signed(v));
  const trend = $('#taxTrend');
  trend.className = `trend ${tone(long + short)}`;
  trend.innerHTML = `<span>gain if you sold all ${esc(moneyRound(value))} today${d.coverage < 0.995 ? ` (${esc(pct(d.coverage))} of your fund value; the rest is below)` : ''}</span>`;

  const ex = d.exemption;
  const sub = (parts) => parts.filter(([, v]) => v).map(([label, v]) => `${label} ${gainText(v)}`).join(' · ');
  $('#taxTiles').innerHTML = [
    ['Long-term gains', long, sub([['equity', u.equity.longPaise], ['non-equity', u.other.longPaise]]) || 'none held long enough yet'],
    ['Short-term gains', short, sub([['equity', u.equity.shortPaise], ['non-equity', u.other.shortPaise], ['debt', u.debt.shortPaise]]) || 'none'],
  ].map(([label, v, small]) => `<div class="tax-tile"><span>${esc(label)}</span><strong class="figure ${tone(v)}">${esc(gainText(v))}</strong><small>${esc(small)}</small></div>`).join('')
    + `<div class="tax-tile"><span>Tax-free limit left</span><strong class="figure">${esc(moneyRound(ex.leftPaise))}</strong><small>of ${esc(moneyRound(ex.limitPaise))} on long-term equity gains this year</small><div class="tax-meter"><i data-grow data-pct="${((ex.usedPaise / ex.limitPaise) * 100).toFixed(2)}"></i></div></div>`;
  grow($('#taxTiles'), true);

  const r = d.realised;
  const bookedEquityLong = r.equity.longPaise;
  const lines = [];
  lines.push(bookedEquityLong > 0 ? `You've booked <b>${esc(moneyRound(bookedEquityLong))}</b> of long-term equity gains this financial year.` : 'No long-term equity gains booked this financial year.');
  if (u.equity.longPaise > 0) lines.push(u.equity.longPaise <= ex.leftPaise ? `Your unsold long-term equity gains of <b>${esc(moneyRound(u.equity.longPaise))}</b> are within the limit left.` : `Your unsold long-term equity gains of <b>${esc(moneyRound(u.equity.longPaise))}</b> are <b>${esc(moneyRound(u.equity.longPaise - ex.leftPaise))}</b> over the limit left.`);
  $('#taxHeadline').innerHTML = lines.join(' ');

  $('#taxFundsFold summary').textContent = `Gain by fund · ${d.funds.length}`;
  $('#taxFunds').innerHTML = d.funds.map((f) => {
    if (!f.covered) return `<div class="tax-fund muted"><span class="tax-fund-name"><b>${esc(f.name)}</b><small>${esc(taxClassLabel(f))} · purchase history incomplete, not counted</small></span><span></span></div>`;
    const next = f.nextLongFrom ? ` · more turns long-term ${esc(ymdDate(f.nextLongFrom))}` : '';
    const split = f.taxClass === 'debt' ? `slab rate ${gainText(f.unrealised.shortPaise)}` : `long ${gainText(f.unrealised.longPaise)} · short ${gainText(f.unrealised.shortPaise)}`;
    const total = f.unrealised.longPaise + f.unrealised.shortPaise;
    return `<div class="tax-fund"><span class="tax-fund-name"><b>${esc(f.name)}</b><small><i class="tax-class ${f.taxClass}" title="${f.sure === false ? 'Depends on how much of the fund is in Indian shares' : ''}">${esc(taxClassLabel(f))}</i> ${esc(split)}${next}</small></span><span class="tax-fund-gain"><b class="figure ${tone(total)}">${esc(gainText(total))}</b><small>on ${esc(moneyRound(f.valuePaise))}</small></span></div>`;
  }).join('');
  rise($('#taxFunds'), true);

  const soon = d.soon.slice(0, 8);
  $('#taxSoon').innerHTML = soon.length ? `<div class="subhead"><h3>Turning long-term in the next 90 days</h3></div>${soon.map((s) => `<div class="tax-row"><span>${esc(ymdDate(s.date))}</span><span>${esc(s.name)}<small>${esc(moneyRound(s.valuePaise))} worth</small></span><strong class="${tone(s.gainPaise)}">${esc(gainText(s.gainPaise))}</strong></div>`).join('')}${d.soon.length > soon.length ? `<p class="fine-print">and ${d.soon.length - soon.length} more purchases.</p>` : ''}` : '';

  $('#taxSold').innerHTML = r.sales.length || r.incomplete.length
    ? `<div class="subhead"><h3>Sold this financial year</h3></div>${r.sales.map((s) => `<div class="tax-row"><span>${esc(ymdDate(s.date))}</span><span>${esc(s.name)}<small>${esc(moneyRound(s.valuePaise))} · ${esc([s.longPaise ? `long ${gainText(s.longPaise)}` : '', s.shortPaise ? `short ${gainText(s.shortPaise)}` : ''].filter(Boolean).join(' · ') || 'no gain')}</small></span><strong class="${tone(s.longPaise + s.shortPaise)}">${esc(gainText(s.longPaise + s.shortPaise))}</strong></div>`).join('')}${r.incomplete.length ? `<p class="fine-print">Not counted (purchase history incomplete): ${esc(r.incomplete.join(', '))}.</p>` : ''}`
    : '';

  const e = d.elss;
  $('#taxElss').innerHTML = e ? `<div class="subhead"><h3>ELSS · tax-saving funds</h3></div><div class="tax-elss">${[
    ['Invested this year', e.investedThisFyPaise === null ? '—' : moneyRound(e.investedThisFyPaise)],
    ['Still locked in', moneyRound(e.lockedValuePaise)],
    ['Next unlock', e.nextUnlock ? `${moneyRound(e.nextUnlock.valuePaise)} · ${ymdDate(e.nextUnlock.date)}` : '—']
  ].map(([label, v]) => `<div><span>${esc(label)}</span><strong class="figure">${esc(v)}</strong></div>`).join('')}</div><p class="fine-print">Each ELSS purchase is locked for 3 years from its date. ELSS counts towards the ₹1.5 lakh deduction only under the old tax regime.</p>` : '';

  $('#taxCoverage').textContent = d.missing.length ? `Not in these figures: ${d.missing.join(', ')}. Their CDSL emails don't cover every purchase (units bought before your email history, or a cost that isn't known).` : '';
}

function clearTax() {
  ['#taxTiles', '#taxHeadline', '#taxFunds', '#taxSoon', '#taxSold', '#taxElss', '#taxCoverage', '#taxTrend'].forEach((sel) => { $(sel).innerHTML = ''; });
  countTo($('#taxGain'), null);
  $('#tax').hidden = true;
}

function clearPortfolio() {
  clearTax();
  ['#scanCompare', '#scanBench', '#scanChart', '#scanReadout', '#scanCoverage', '#scanHeadline', '#scanTabs', '#scanFunds', '#scanUncompared', '#assetHeadline', '#assetBar', '#assetLegend', '#capHeadline', '#capBar', '#capLegend', '#scanTrend'].forEach((s) => { $(s).innerHTML = ''; });
  countTo($('#scanValue'), null);
  scanState.data = null;
  $('#scan').hidden = true;
  ['#portfolioStats', '#allocationBar', '#allocationLegend', '#holdingsList', '#portfolioNote', '#syncLine', '#casCheck'].forEach((s) => { $(s).innerHTML = ''; });
  countTo($('#portfolioValue'), null);
  $('#portfolioTrend').textContent = '';
}

// --- EPF ----------------------------------------------------------------------------------------

const STALE_EPF_DAYS = 35;
const epfName = (a) => (a.employer ? `${dpName(a.employer.replace(/\bPVT\.?\s*LTD\.?$/i, ''))} ••${a.label}` : a.label ? `PF account ••${a.label}` : 'PF account');
const fyLabel = (fy) => `FY ${fy}`;
// The latest year in the passbook with something in it: interest credited, else contributions so far.
function passbookLine(p) {
  if (!p) return '';
  const sum = (x) => (x ? x.employeePaise + x.employerPaise : 0);
  const withInterest = p.years.filter((y) => sum(y.interest) > 0).at(-1);
  const parts = [];
  if (withInterest) parts.push(`Interest ${fyLabel(withInterest.fy)} ${moneyRound(sum(withInterest.interest))}`);
  const latest = p.years.at(-1);
  if (latest && sum(latest.contributions) > 0) parts.push(`${fyLabel(latest.fy)} so far ${moneyRound(sum(latest.contributions))}`);
  if (latest && sum(latest.withdrawals) > 0) parts.push(`withdrawn ${moneyRound(sum(latest.withdrawals))}`);
  return parts.join(' · ');
}

function renderEpf(data) {
  const e = data.epf;
  const panel = $('#epf');
  panel.classList.remove('is-loading');
  if (!e) {
    $('#epfValue').textContent = '—';
    $('#epfNote').textContent = "Couldn't load your EPF just now.";
    return;
  }
  if (!e.accounts.length) {
    countTo($('#epfValue'), null);
    $('#epfValue').textContent = 'Not added yet';
    ['#epfTrend', '#epfStats', '#epfSplit', '#epfLegend', '#epfNote'].forEach((s) => { $(s).innerHTML = ''; });
    $('#epfAccounts').innerHTML = '<ol class="setup-steps"><li>In WhatsApp, ask the <b>EPFO bot</b> for your balance. It sends an OTP, so Kosh can\'t do this part for you.</li><li>Tap <b>Download Passbook</b> and <b>forward the PDF to Kosh\'s WhatsApp bot</b>. It reads it and replies with what it saved. Have more than one Member ID? Do each one.</li><li>No bot set up yet? Copy the <b>“Your EPF Balance”</b> reply instead, tap <b>Update EPF</b> and paste it.</li></ol>';
    return;
  }
  countTo($('#epfValue'), e.totalPaise, moneyRound);
  const trend = $('#epfTrend');
  if (e.changePaise !== null) {
    trend.className = `trend ${tone(e.changePaise)}`;
    trend.innerHTML = `<b>${esc(signed(e.changePaise))}</b> <span>since your check on ${esc(shortDate(e.changeSince))}</span>`;
  } else {
    trend.className = 'trend';
    trend.textContent = `Checked ${shortDate(e.checkedAt)}`;
  }
  // Interest comes from forwarded passbooks only; the EPFO bot's balance reply doesn't show it.
  const interestTitle = e.interest?.length
    ? `Interest credited: ${e.interest.map((y) => `${fyLabel(y.fy)} ${moneyRound(y.paise)}`).join(', ')}. It's already part of your share and the employer share.`
    : 'No interest credited in the passbook yet. EPFO credits it once a year, for the year to March.';
  const chips = [
    ['Your share', e.employeePaise],
    ['Employer share', e.employerPaise],
    ...(e.interestPaise !== null && e.interestPaise !== undefined ? [['Interest earned', e.interestPaise, interestTitle]] : []),
    ['Pension (EPS)', e.pensionPaise]
  ];
  $('#epfStats').innerHTML = chips.map(([label, v, title]) => `<div${title ? ` title="${esc(title)}"` : ''}><span>${esc(label)}</span><strong>${esc(moneyRound(v))}</strong></div>`).join('');
  const shares = e.employeePaise + e.employerPaise;
  const parts = shares ? [['Your share', e.employeePaise], ['Employer share', e.employerPaise]].filter(([, v]) => v > 0) : [];
  $('#epfSplit').innerHTML = parts.map(([label, v], i) => `<span class="cat-${i}" data-grow data-delay="${200 + i * 90}" data-pct="${((v / shares) * 100).toFixed(2)}" title="${esc(label)}"></span>`).join('');
  grow($('#epfSplit'), animateNext);
  $('#epfLegend').innerHTML = parts.map(([label, v], i) => `<span><i class="cat-${i}"></i>${esc(label)} <b>${esc(pct(v / shares))}</b></span>`).join('');

  $('#epfAccounts').innerHTML = e.accounts.map((a) => {
    const status = a.lastContribution
      ? (a.active ? `Last contribution ${ymdDate(a.lastContribution)}` : `No contribution since ${fullDay(a.lastContribution)}`)
      : 'Contribution date not shown';
    const split = a.employeePaise !== null && a.employerPaise !== null ? `You ${moneyRound(a.employeePaise)} · employer ${moneyRound(a.employerPaise)}` : '';
    const change = a.changePaise ? signed(a.changePaise) : `checked ${shortDate(a.checkedAt)}`;
    return `<div class="epf-row"><span class="monogram${a.active ? '' : ' idle'}" aria-hidden="true">PF</span><span class="watch-name"><b>${esc(epfName(a))}${a.active ? '<span class="epf-tag">Active</span>' : ''}</b><small>${esc(status)}</small>${split ? `<small>${esc(split)}</small>` : ''}${a.passbook && passbookLine(a.passbook) ? `<small>${esc(passbookLine(a.passbook))}</small>` : ''}</span><span class="watch-amount"><b class="figure">${esc(moneyRound(a.totalPaise))}</b><small class="${a.changePaise ? tone(a.changePaise) : ''}"${a.changePaise ? ` title="Since your check on ${esc(shortDate(a.changeSince))}"` : ''}>${esc(change)}</small></span><button class="watch-hide" data-epf-remove="${esc(a.key)}" title="Forget this PF account" aria-label="Forget ${esc(epfName(a))}">✕</button></div>`;
  }).join('');
  rise($('#epfAccounts'), animateNext);

  const days = Math.floor((Date.now() - Date.parse(e.checkedAt)) / 864e5);
  $('#epfNote').textContent = days > STALE_EPF_DAYS
    ? `Last checked ${days} days ago. EPF can't update by itself because the EPFO bot needs an OTP. After your next salary, forward the passbook to Kosh's WhatsApp bot again.`
    : "EPF updates when you forward the EPFO passbook (or its balance message) to Kosh's WhatsApp bot. Once a month, after your salary, is enough.";
}

function clearEpf() {
  countTo($('#epfValue'), null);
  ['#epfTrend', '#epfStats', '#epfSplit', '#epfLegend', '#epfAccounts', '#epfNote'].forEach((s) => { $(s).innerHTML = ''; });
  $('#epf').classList.add('is-loading');
}

async function postDashboard(body) {
  const response = await fetch('/api/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) { showLogin(); return null; }
  if (!response.ok) throw Object.assign(new Error(result.error || 'Something went wrong. Try again.'), { data: result });
  return result;
}

$('#epfForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('#epfSubmit');
  button.disabled = true;
  button.textContent = 'Reading…';
  $('#epfError').textContent = '';
  try {
    const result = await postDashboard({ action: 'epf', text: $('#epfText').value });
    $('#epfDialog').close();
    if (!result) return;
    $('#epfText').value = '';
    toast(result.message);
    await load({ quiet: true });
  } catch (err) {
    $('#epfError').textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Save';
  }
});

$('#epf').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-epf-remove]');
  if (!button) return;
  const account = lastData?.epf?.accounts.find((a) => a.key === button.dataset.epfRemove);
  if (!window.confirm(`Forget ${account ? epfName(account) : 'this PF account'}, its passbook and past checks? Forwarding them again brings it back.`)) return;
  try {
    if (!(await postDashboard({ action: 'epf-remove', key: button.dataset.epfRemove }))) return;
    toast('PF account removed');
    await load({ quiet: true });
  } catch (err) {
    toast(err.message);
  }
});

// --- SMS vs bank statements --------------------------------------------------------------------

const sign = (kind) => (kind === 'credit' ? '+' : '−');
const isoDay = (date) => new Date(`${date}T12:00:00+05:30`);
function periodLabel(c) {
  const from = isoDay(c.periodFrom);
  const to = isoDay(c.periodTo);
  const wholeMonth = from.getUTCDate() === 1 && new Date(to.getTime() + 864e5).getUTCDate() === 1 && from.getUTCMonth() === to.getUTCMonth();
  return wholeMonth
    ? from.toLocaleDateString('en-IN', { timeZone: IST, month: 'long', year: 'numeric' })
    : `${dayLabel(c.periodFrom)} – ${to.toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' })}`;
}
const diffRow = (date, name, amount, cls = '') => `<div class="diff-row"><span>${esc(date)}</span><span>${esc(name)}</span><strong class="${cls}">${esc(amount)}</strong></div>`;

function renderStatements(data) {
  const checks = data.statements ?? [];
  if (!checks.length) {
    $('#statementList').innerHTML = empty('No bank statements yet. The Gmail script imports your ICICI and HDFC monthly statements once their PDF passwords are added in Vercel (README → “Bank statements”).');
    return;
  }
  const total = (field) => checks.reduce((sum, c) => sum + (c[field] || 0), 0);
  // One line says how the check went; each statement opens on a tap.
  const differing = checks.filter((c) => c.differences);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const summary = differing.length
    ? `<p class="stmt-summary warning"><b>${esc(plural(total('differences'), 'difference'))}</b> in ${esc(plural(differing.length, 'statement'))} · ${esc(plural(checks.length, 'statement'))} checked</p>`
    : `<p class="stmt-summary positive"><b>All ${esc(plural(checks.length, 'statement'))} match your SMS</b> · ${esc(String(total('transactions')))} transactions checked</p>`;
  const groups = new Map();
  for (const c of checks) {
    const key = isoDay(c.periodTo).toLocaleDateString('en-IN', { timeZone: IST, month: 'short', year: 'numeric' });
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const row = (c) => {
    const onlyHistory = !c.matched && !c.differences;
    const status = c.differences
      ? `<span class="status warning">${c.differences} difference${c.differences === 1 ? '' : 's'}</span>`
      : onlyHistory ? '<span class="status muted">before SMS alerts</span>' : '<span class="status positive">matches SMS</span>';
    const facts = [`${c.transactions} transactions`, `${c.matched} matched an SMS`];
    if (c.history && !onlyHistory) facts.push(`${c.history} before SMS began`);
    const closing = c.closingPaise === null ? '<span class="closing"></span>' : `<span class="closing"><i>Closing</i><b class="figure">${esc(moneyRound(c.closingPaise))}</b></span>`;

    const parts = [];
    if (c.missing.length) parts.push(`<h4>On the statement, no SMS · added to your totals</h4>${c.missing.map((m) => diffRow(dayLabel(m.date), m.name || 'Unnamed transaction', `${sign(m.kind)}${money(m.amountPaise)}`, m.kind === 'credit' ? 'positive' : '')).join('')}`);
    if (c.extra.length) parts.push(`<h4>SMS not on the statement · left out of totals</h4>${c.extra.map((x) => diffRow(shortDate(x.receivedAt), x.merchant, `${sign(x.kind)}${money(x.amountPaise)}`, x.kind === 'credit' ? 'positive' : '')).join('')}`);
    if (c.balanceDiffs.length) parts.push(`<h4>Balance in the SMS differs from the statement</h4>${c.balanceDiffs.map((b) => diffRow(dayLabel(b.date), b.name, `SMS ${money(b.smsBalancePaise)} · statement ${money(b.statementBalancePaise)}`)).join('')}`);
    if (c.warnings.length) parts.push(`<p class="warning">Check this statement: ${esc(c.warnings.join('; '))}.</p>`);
    if (!parts.length) parts.push(`<p class="muted">${onlyHistory ? `Imported as history: your SMS for this account start ${c.smsSince ? esc(shortDate(isoDay(c.smsSince))) : 'later'}.` : 'Every transaction on the statement has a matching SMS, and nothing extra.'}</p>`);

    const period = periodLabel(c).includes('–') ? ` · ${esc(periodLabel(c))}` : '';
    return `<details class="statement"><summary>${bankMark(c.bank)}<span class="statement-title"><b>${esc(accountName(c))}${period}</b><small>${esc(facts.join(' · '))}</small></span>${status}${closing}</summary><div class="statement-body">${parts.join('')}</div></details>`;
  };
  // The latest month and any month with a difference are shown; the rest fold under one line.
  const group = ([month, list]) => `<div class="stmt-group"><h4>${esc(month)}</h4><div class="stmt-list">${list.map(row).join('')}</div></div>`;
  const all = [...groups];
  const shown = all.filter(([, list], i) => i === 0 || list.some((c) => c.differences));
  const older = all.filter((g) => !shown.includes(g));
  const part = (list) => list.map(group).join('');
  $('#statementList').innerHTML = `${summary}${part(shown)}${older.length ? `<details class="stmt-older"><summary>${esc(plural(older.length, 'older month'))}</summary>${part(older)}</details>` : ''}`;
}


// --- Net worth ----------------------------------------------------------------------------------
// Bank + investments + EPF + PPF, less card dues and loans. Investments come from /api/portfolio,
// which loads after the dashboard, so this draws once both are in (and again on each refresh).
const worthState = { investments: undefined }; // undefined while loading, null if it failed
const worthMoney = (v) => (v < 0 ? `−${moneyRound(-v)}` : moneyRound(v));
const dayMs = (ymd) => Date.parse(`${ymd}T00:00:00Z`);

// Net worth over time as a soft line behind the figure: every nightly snapshot, then today live.
// The scale is the range of the line (not from zero), so a few percent of change still shows.
function drawWorthChart(series) {
  const chart = $('#worthChart');
  if (series.length < 2) { chart.innerHTML = ''; return []; }
  const [t0, t1] = [dayMs(series[0].date), dayMs(series.at(-1).date)];
  const values = series.map((p) => p.paise);
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const pad = (high - low) * 0.12 || Math.abs(high) * 0.04 || 1;
  const x = (date) => (t1 > t0 ? ((dayMs(date) - t0) / (t1 - t0)) * 100 : 100);
  const y = (v) => 38 - ((v - low + pad) / (high - low + 2 * pad)) * 28;
  const points = series.map((p) => [x(p.date), y(p.paise)]);
  const line = smoothPath(points);
  const area = `${line} L100,40 L0,40 Z`;
  chart.innerHTML = `<div class="worth-plot" data-grow data-clip data-delay="250"><svg viewBox="0 0 100 40" preserveAspectRatio="none"><defs><linearGradient id="worthFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="fill-top"></stop><stop offset="1" class="fill-bottom"></stop></linearGradient></defs><path class="daily-area" d="${area}" fill="url(#worthFill)"></path><path class="daily-line" d="${line}"></path></svg></div><span class="worth-dot"></span>`;
  grow(chart, animateNext);
  return points;
}

function renderNetWorth() {
  const data = lastData;
  if (!data || worthState.investments === undefined) return;
  $('#networth').classList.remove('is-loading');
  const w = netWorthOf(data, worthState.investments);
  countTo($('#worthValue'), w.totalPaise, worthMoney);

  const today = istDay(new Date());
  const past = (data.netWorthHistory ?? []).filter((h) => h.date < today).map((h) => ({ date: h.date, paise: h.totalPaise }));
  const series = [...past, { date: today, paise: w.totalPaise, live: true }];
  // Change over about a month: the last snapshot at least 30 days old, else the oldest there is.
  const monthAgo = new Date(dayMs(today) - 30 * 864e5).toISOString().slice(0, 10);
  const before = [...past].reverse().find((p) => p.date <= monthAgo) ?? past[0];
  const trend = $('#worthTrend');
  if (before) {
    const change = w.totalPaise - before.paise;
    trend.className = `trend ${tone(change)}`;
    trend.innerHTML = `<b>${esc(signed(change))}</b> <span>since ${esc(fullDay(before.date))}</span>`;
  } else {
    trend.className = 'trend';
    // A line needs two days: one saved by the 07:30 run on an earlier day, plus today.
    const savedToday = (data.netWorthHistory ?? []).some((h) => h.date === today);
    trend.textContent = savedToday ? 'The line behind this appears tomorrow, once there are two days to join' : 'The line behind this appears a day after the first 07:30 snapshot';
  }

  const points = drawWorthChart(series);
  const dot = $('#worthChart .worth-dot');
  const readout = (i) => {
    const p = series[i];
    $('#worthReadout').innerHTML = points.length ? `${esc(p.live ? 'Today' : fullDay(p.date))} · <b>${esc(worthMoney(p.paise))}</b>` : '';
    if (dot) { dot.style.left = `${points[i][0]}%`; dot.style.top = `${(points[i][1] / 40) * 100}%`; }
  };
  readout(series.length - 1);
  const head = $('#worthHead');
  head.onpointermove = (event) => {
    if (!points.length) return;
    const box = $('#worthChart').getBoundingClientRect();
    const at = ((event.clientX - box.left) / box.width) * 100;
    let best = 0;
    points.forEach(([px], i) => { if (Math.abs(px - at) < Math.abs(points[best][0] - at)) best = i; });
    readout(best);
  };
  head.onpointerleave = () => readout(series.length - 1);

  const own = [['Bank accounts', w.assets.bank], ['Cash', w.assets.cash], ['Investments', w.assets.investments], ['EPF', w.assets.epf], ['PPF', w.assets.ppf], ['Other assets', w.assets.other]].filter(([, v]) => v > 0);
  $('#worthOwnTotal').textContent = moneyRound(w.assetsPaise);
  $('#worthBar').innerHTML = own.map(([label, v], i) => `<span class="cat-${i}" data-grow data-delay="${200 + i * 90}" data-pct="${((v / (w.assetsPaise || 1)) * 100).toFixed(2)}" title="${esc(label)}"></span>`).join('');
  grow($('#worthBar'), animateNext);
  $('#worthOwn').innerHTML = own.map(([label, v], i) => `<div><span><span class="swatch cat-${i}"></span>${esc(label)}</span><b class="figure">${esc(moneyRound(v))}</b><small>${esc(pct(v / (w.assetsPaise || 1)))}</small></div>`).join('') || empty('Nothing yet.');
  $('#worthOweTotal').textContent = moneyRound(w.owedPaise);
  const owe = [['Credit cards', w.owed.cards], ['Loans', w.owed.loans]];
  $('#worthOwe').innerHTML = owe.map(([label, v]) => `<div><span><span class="swatch owe"></span>${esc(label)}</span><b class="figure">${esc(moneyRound(v))}</b><small>${w.assetsPaise ? esc(pct(v / w.assetsPaise)) : ''}</small></div>`).join('');

  const notes = [];
  if (w.missing.length) notes.push(`Not counted yet: ${w.missing.join(', ')} (no balance known).`);
  if (!data.ppf) notes.push('Add your PPF below to include it.');
  if (!(data.loans ?? []).length) notes.push('Add your loan under My loans to count what you owe on it.');
  if (past.length < 1) notes.push('Kosh saves a snapshot every night, so the line behind the figure fills in from here.');
  $('#worthNote').textContent = notes.join(' ');
}

// --- Card bills ---------------------------------------------------------------------------------
// From each card's monthly statement email: what's due, by when, and what's been paid since.
const daysFromToday = (ymd) => Math.round((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${istDay(new Date())}T00:00:00Z`)) / 864e5);
const logoTile = (bank, cls = 'bank-icon') => {
  const key = issuerTint(bank);
  return LOGOS[key] ? `<span class="${cls} logo"><img src="${LOGOS[key]}" alt="" /></span>` : `<span class="${cls} tint-${key}">${esc(bank[0])}</span>`;
};

function renderCardBills(data) {
  const cards = data.cards ?? [];
  const withBill = cards.filter((c) => c.statement && Number.isFinite(c.statement.totalDuePaise));
  if (!withBill.length) { $('#cardBills').innerHTML = ''; return; }
  const rows = withBill.map((c) => {
    const st = c.statement;
    const left = Math.max(0, st.totalDuePaise - (c.paidPaise ?? 0));
    const days = st.dueDate ? daysFromToday(st.dueDate) : null;
    const status = left === 0 ? ['positive', st.totalDuePaise ? 'Paid' : 'Nothing due']
      : days === null ? ['', 'Due date not shown']
        : days < 0 ? ['warning', `Overdue ${-days} day${days === -1 ? '' : 's'}`]
          : days === 0 ? ['warning', 'Due today'] : ['', `Due in ${days} day${days === 1 ? '' : 's'}`];
    const facts = [`${st.month ?? 'Statement'} bill ${moneyRound(st.totalDuePaise)}`];
    if (st.dueDate) facts.push(`due ${ymdDate(st.dueDate)}`);
    if (left && st.minimumDuePaise) facts.push(`min ${moneyRound(st.minimumDuePaise)}`);
    if (c.paidPaise) facts.push(`paid ${moneyRound(c.paidPaise)}`);
    return `<div class="bill-row">${logoTile(c.issuer)}<span class="account-name"><b>${esc(c.issuer.replace(/\s*Card$/i, ''))} card${c.cards?.length ? ` ••${esc(c.cards.join(' ••'))}` : ''}</b><small>${esc(facts.join(' · '))}</small></span><span class="bill-amount"><strong class="figure">${left ? esc(money(left)) : '✓'}</strong><span class="status ${status[0]}">${esc(status[1])}</span></span></div>`;
  });
  const missing = cards.filter((c) => !withBill.includes(c)).map((c) => c.issuer.replace(/\s*Card$/i, ''));
  $('#cardBills').innerHTML = `<p class="eyebrow">Bills</p>${rows.join('')}${missing.length ? `<p class="fine-print">${esc(missing.join(', '))}: the bill shows once a statement email for it reaches Kosh.</p>` : ''}`;
}

// --- Savings ------------------------------------------------------------------------------------
// Money in (less transfers between your own accounts) minus spending, per month. Investing counts
// as saving. The emergency fund is bank balances against usual monthly spending.
const rateText = (m) => (m && m.ratePct !== null ? `${m.ratePct}%` : '—');
function renderSavings(data) {
  const months = data.cashflow ?? [];
  if (!months.length) return;
  $('#savings').classList.remove('is-loading');
  const now = months.at(-1);
  const done = months.filter((m) => !m.current && m.inPaise > 0);
  const last = done.at(-1);
  const show = last ?? now;
  $('#savingsEyebrow').textContent = `Savings rate · ${show === now ? 'this month so far' : new Date(`${show.month}-15T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, month: 'long' })}`;
  $('#savingsRate').textContent = rateText(show);
  const trend = $('#savingsTrend');
  trend.className = `trend ${tone(show.savedPaise)}`;
  trend.innerHTML = `<b>${esc(signed(show.savedPaise))}</b> <span>${show.savedPaise >= 0 ? 'saved' : 'more spent than came in'}${show !== now ? ` · this month so far ${esc(rateText(now))}` : ''}</span>`;
  const chips = [['In', moneyRound(show.inPaise)], ['Spent', moneyRound(show.spentPaise)], ['Invested', moneyRound(show.investedPaise)]];
  if (data.emergency) chips.push(['Emergency fund', `${data.emergency.months} months`]);
  $('#savingsStats').innerHTML = chips.map(([k, v]) => `<div><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join('');
  const recent = months.slice(-6);
  const top = Math.max(...recent.map((m) => Math.abs(m.ratePct ?? 0)), 1);
  $('#savingsBars').innerHTML = recent.map((m, i) => `<div class="savings-month${m.current ? ' live' : ''}${(m.ratePct ?? 0) < 0 ? ' negative' : ''}" title="${esc(`${m.label}: in ${moneyRound(m.inPaise)}, spent ${moneyRound(m.spentPaise)}`)}"><b>${esc(rateText(m))}</b><span class="savings-bar"><i data-grow data-dim="height" data-delay="${150 + i * 50}" data-pct="${Math.max(3, (Math.abs(m.ratePct ?? 0) / top) * 100).toFixed(1)}"></i></span><em>${esc(m.label)}</em></div>`).join('');
  grow($('#savingsBars'), animateNext);
  const notes = [];
  if (data.emergency) notes.push(`Emergency fund: ${moneyRound(data.emergency.liquidPaise)} in the bank covers ${data.emergency.months} months of your usual ${moneyRound(data.emergency.avgSpendPaise)} spending (average of the last ${data.emergency.basedOn === 1 ? 'full month' : `${data.emergency.basedOn} full months`}).`);
  notes.push('Money moved between your own accounts isn’t counted as money in. Investing counts as saving.');
  $('#savingsNote').textContent = notes.join(' ');
}

// --- Year in review -----------------------------------------------------------------------------
// A financial year at a glance (lib/review.js). Opens on the last complete year Kosh has rows for.
const fyNow = () => { const d = istDay(Date.now()); return Number(d.slice(5, 7)) >= 4 ? Number(d.slice(0, 4)) : Number(d.slice(0, 4)) - 1; };

function reviewHtml(r) {
  const stat = (k, v, cls = '') => `<div><span>${esc(k)}</span><strong class="${cls}">${esc(v)}</strong></div>`;
  const stats = [stat('Money in', moneyRound(r.inPaise)), stat('Spent', moneyRound(r.spentPaise)), stat('Invested', moneyRound(r.investedPaise))];
  if (r.netWorth) stats.push(stat('Net worth', signed(r.netWorth.changePaise), tone(r.netWorth.changePaise)));
  const topCat = r.categories[0]?.paise || 1;
  const cats = r.categories.map((c, i) => `<li class="cat-${esc(c.id)}"><i></i><span class="cat-name"><b>${esc(c.label)}</b></span><b>${esc(moneyRound(c.paise))}</b><em>${c.pct}%</em><span class="cat-bar"><span data-grow data-pct="${((c.paise / topCat) * 100).toFixed(2)}" data-delay="${200 + i * 60}"></span></span></li>`).join('');
  const topMonth = Math.max(...r.months.map((m) => m.paise), 1);
  const months = r.months.map((m, i) => `<div class="savings-month${m.month === r.biggest?.month ? ' live' : ''}" title="${esc(`${m.label}: ${moneyRound(m.paise)}`)}"><b>${esc(short(m.paise))}</b><span class="savings-bar"><i data-grow data-dim="height" data-delay="${150 + i * 40}" data-pct="${Math.max(3, (m.paise / topMonth) * 100).toFixed(1)}"></i></span><em>${esc(m.label)}</em></div>`).join('');
  const merchants = r.merchants.map((m) => `<div class="review-place"><span class="monogram">${esc(initials(m.merchant))}</span><span><b>${esc(m.merchant)}</b><small>${m.count} payment${m.count === 1 ? '' : 's'}</small></span><strong class="figure">${esc(moneyRound(m.paise))}</strong></div>`).join('');
  const facts = [];
  if (r.biggest) facts.push(`Biggest month: <b>${esc(new Date(`${r.biggest.month}-15T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, month: 'long', year: 'numeric' }))}</b>, ${esc(moneyRound(r.biggest.paise))} spent.`);
  if (r.subscriptions) facts.push(`Subscriptions: <b>${esc(moneyRound(r.subscriptions.paise))}</b> across ${r.subscriptions.count} service${r.subscriptions.count === 1 ? '' : 's'}.`);
  if (r.netWorth) facts.push(`Net worth went from ${esc(moneyRound(r.netWorth.fromPaise))} (${esc(dayLabel(r.netWorth.fromDate))}) to <b>${esc(moneyRound(r.netWorth.toPaise))}</b> (${esc(dayLabel(r.netWorth.toDate))}).`);
  if (r.epf) facts.push(`EPF: ${esc(moneyRound(r.epf.contributedPaise))} contributed${r.epf.interestPaise ? `, <b>${esc(moneyRound(r.epf.interestPaise))}</b> interest credited` : ''}.`);
  if (r.ppf) facts.push(`PPF: <b>${esc(moneyRound(r.ppf.paise))}</b> deposited in ${r.ppf.deposits} transfer${r.ppf.deposits === 1 ? '' : 's'}.`);
  const scope = r.partialFrom ? `From ${fullDay(r.partialFrom)}, when Kosh's records start` : `${fullDay(r.from)} to ${fullDay(r.to)}`;
  return `<p class="modal-copy">${esc(scope)}${r.complete ? '' : ' · year still running'}</p>
    <div class="review-hero"><span>Saved</span><strong class="figure ${tone(r.savedPaise)}">${esc(moneyRound(r.savedPaise))}</strong>${r.ratePct !== null ? `<em>${esc(String(r.ratePct))}% of money in</em>` : ''}</div>
    <div class="portfolio-stats">${stats.join('')}</div>
    ${r.text ? `<p class="review-text"><span class="spark" aria-hidden="true">✦</span> ${esc(r.text)}</p>` : ''}
    ${cats ? `<div class="subhead"><h3>Where it went</h3></div><ul class="category-list">${cats}</ul>` : ''}
    ${months ? `<div class="subhead"><h3>Spending by month</h3></div><div class="savings-bars review-months">${months}</div>` : ''}
    ${merchants ? `<div class="subhead"><h3>Top places</h3></div>${merchants}` : ''}
    ${facts.length ? `<ul class="review-facts">${facts.map((f) => `<li>${f}</li>`).join('')}</ul>` : ''}`;
}

async function openReview(fyStart = null) {
  const dialog = $('#reviewDialog');
  const body = $('#reviewBody');
  if (!dialog.open) dialog.showModal();
  body.innerHTML = '<div class="skel skel-row"></div><div class="skel skel-row"></div><div class="skel skel-row"></div>';
  try {
    const result = await postDashboard({ action: 'review', fyStart });
    if (!result) return;
    const r = result.review;
    const select = $('#reviewYear');
    select.innerHTML = (result.years ?? []).map((y) => `<option value="${y.fyStart}">FY ${esc(y.label)}</option>`).join('');
    select.hidden = (result.years ?? []).length < 2;
    if (!r) { $('#reviewTitle').textContent = 'Your year'; body.innerHTML = empty('No payments recorded in this financial year yet.'); return; }
    select.value = String(r.fyStart);
    $('#reviewTitle').textContent = `FY ${r.fy}`;
    body.innerHTML = reviewHtml(r);
    grow(body, true);
  } catch (error) {
    body.innerHTML = empty(error.message || 'Could not load the review.');
  }
}

$('#reviewOpen').addEventListener('click', () => openReview());
$('#reviewBannerOpen').addEventListener('click', () => openReview(fyNow() - 1));
$('#reviewYear').addEventListener('change', (event) => openReview(Number(event.target.value)));
// April: last year has just closed, so the top of the dashboard points to its review (until hidden).
function renderReviewBanner(data) {
  const month = Number(istDay(Date.now()).slice(5, 7));
  const fy = fyNow() - 1;
  const key = `kosh:review-banner:${fy}`;
  const banner = $('#reviewBanner');
  const show = month === 4 && (data.cashflow ?? []).some((m) => m.spentPaise > 0) && localStorage.getItem(key) !== 'hidden';
  banner.hidden = !show;
  if (show) $('#reviewBannerText').textContent = `FY ${fy}-${String((fy + 1) % 100).padStart(2, '0')} is done. Here's how your year went.`;
}
$('#reviewBannerClose').addEventListener('click', () => {
  localStorage.setItem(`kosh:review-banner:${fyNow() - 1}`, 'hidden');
  $('#reviewBanner').hidden = true;
});

// --- Coming up ----------------------------------------------------------------------------------
// The next 30 days: loans and card statements give exact dates; everything else is learned from
// when you've paid it before (lib/upcoming.js), and gets surer as more months come in.
function renderUpcoming(data) {
  const u = data.upcoming;
  if (!u) return;
  const out = u.items.filter((i) => i.direction === 'out');
  $('#upcomingTotal').innerHTML = out.length ? `<b class="figure">${esc(moneyRound(u.next30OutPaise))}</b><span>going out</span>` : '';
  $('#upcomingList').innerHTML = u.items.length ? u.items.map((i) => {
    const d = new Date(`${i.date}T12:00:00+05:30`);
    const tags = [];
    if (i.late) tags.push('<i class="tag warning">not seen yet</i>');
    else if (i.confidence === 'learning') tags.push('<i class="tag">learning</i>');
    const icon = i.source === 'pattern' && i.kind !== 'Card bill' ? `<span class="monogram">${esc(initials(i.merchant))}</span>` : logoTile(i.bank ?? i.merchant, 'bank-icon');
    return `<div class="upcoming-row${i.direction === 'in' ? ' incoming' : ''}"><span class="date-chip"><b>${d.toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric' })}</b><small>${esc(d.toLocaleDateString('en-IN', { timeZone: IST, month: 'short' }))}</small></span>${icon}<span class="watch-name"><b>${esc(i.kind)} · ${esc(i.merchant)}</b><small>${esc(i.basis)}</small></span><span class="watch-amount"><b class="figure${i.direction === 'in' ? ' positive' : ''}">${i.direction === 'in' ? '+' : ''}${i.approx ? '~' : ''}${esc(moneyRound(i.amountPaise))}</b>${tags.join('')}</span></div>`;
  }).join('') : empty('Kosh learns when your SIPs, EMIs, rent and bills usually go out once it has seen them two months running.');
  rise($('#upcomingList'), animateNext);
  const banks = (data.accounts ?? []).filter((a) => !a.card && a.bank !== 'Cash' && Number.isFinite(a.balancePaise));
  const balance = banks.reduce((s, a) => s + a.balancePaise, 0);
  const notes = [];
  if (banks.length && out.length) {
    const left = balance - u.beforeSalaryOutPaise;
    notes.push(u.salary ? `Bank balance after what's due before your salary on ${ymdDate(u.salary.date)}: ${left < 0 ? `−${moneyRound(-left)}` : moneyRound(left)}.` : `Bank balance after all of these: ${left < 0 ? `−${moneyRound(-left)}` : moneyRound(left)}.`);
  }
  if (out.some((i) => i.confidence === 'learning')) notes.push('"Learning" means it has been seen in two months so far.');
  $('#upcomingNote').textContent = notes.join(' ');
}

// --- Loans --------------------------------------------------------------------------------------
const KIND_LABEL = { personal: 'personal loan', home: 'home loan', car: 'car loan', education: 'education loan', other: 'loan' };
const ordinal = (n) => `${n}${[, 'st', 'nd', 'rd'][n % 100 >> 3 ^ 1 && n % 10] || 'th'}`;

function renderLoans(data) {
  const loans = data.loans ?? [];
  if (!loans.length) {
    $('#loanList').innerHTML = empty('Add your loan with its outstanding principal, rate, EMI and EMI day (all on the loan statement). Kosh keeps it current from your EMI debits.');
    return;
  }
  $('#loanList').innerHTML = loans.map((l) => {
    const chips = l.closed ? [['Status', 'Paid off']] : [
      ['Next EMI', l.nextEmiOn ? ymdDate(l.nextEmiOn) : '—'],
      ['EMIs left', l.emisLeft === null ? '—' : String(l.emisLeft)],
      ['Last EMI', l.lastEmiOn ? new Date(`${l.lastEmiOn}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, month: 'short', year: 'numeric' }) : '—'],
      ['Interest to go', l.interestLeftPaise === null ? '—' : moneyRound(l.interestLeftPaise)]
    ];
    const recent = l.recent.map((p) => `<div class="diff-row"><span>${esc(dayLabel(p.date))}</span><span title="Principal + interest">${esc(moneyRound(p.principalPaise))} + ${esc(moneyRound(p.interestPaise))} interest</span><strong class="${p.seen ? 'positive' : 'muted'}" title="${p.seen ? 'Debit SMS seen' : 'No matching debit SMS yet; counted as paid'}">${p.seen ? '✓ seen' : 'not seen'}</strong></div>`).join('');
    return `<article class="loan">
      <div class="loan-head">${logoTile(l.lender)}<span class="account-name"><b>${esc(l.lender)} ${esc(KIND_LABEL[l.kind] ?? 'loan')}</b><small>${esc(`${l.ratePct}% · EMI ${money(l.emiPaise)} on the ${ordinal(l.emiDay)}`)}</small></span><span class="loan-owed"><small>Outstanding</small><strong class="figure">${esc(moneyRound(l.outstandingPaise))}</strong></span></div>
      <div class="loan-chips">${chips.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
      ${recent ? `<div class="loan-recent">${recent}</div>` : ''}
      ${l.warning ? `<p class="warning">${esc(l.warning)}</p>` : ''}
      <p class="fine-print">Since ${esc(fullDay(l.asOf))}: ${esc(String(l.paidSinceAsOf.count))} EMI${l.paidSinceAsOf.count === 1 ? '' : 's'}, ${esc(moneyRound(l.paidSinceAsOf.interestPaise))} interest and ${esc(moneyRound(l.paidSinceAsOf.principalPaise))} principal. <button type="button" class="link-button" data-loan-edit="${esc(l.id)}">Edit</button> · <button type="button" class="link-button" data-loan-remove="${esc(l.id)}">Remove</button></p>
    </article>`;
  }).join('');
  rise($('#loanList'), animateNext);
}

// --- Goals --------------------------------------------------------------------------------------
// Progress needs the net worth, and that needs the holdings, which load after the rest: so this is
// drawn with the dashboard and again once the portfolio is in (or has failed).
const goalFollows = (track) => (track === 'manual' ? GOAL_TRACK_LABEL.manual : `Follows your ${GOAL_TRACK_LABEL[track].toLowerCase()}`);
function goalStatuses() {
  const known = Number.isFinite(worthState.investments);
  return goalsOf(lastData?.goals ?? [], netWorthOf(lastData ?? {}, known ? worthState.investments : null), { investmentsKnown: known });
}
function renderGoals() {
  if (!lastData) return;
  const list = $('#goalList');
  const goals = goalStatuses();
  if (!goals.length) {
    list.innerHTML = empty('Name what you are saving for, with an amount and a date if it has one. Kosh shows how far along you are and what it needs each month.');
    $('#goalNote').textContent = '';
    return;
  }
  list.innerHTML = goals.map((g, i) => {
    const unknown = g.currentPaise === null;
    const progress = unknown
      ? (worthState.investments === undefined ? 'Waiting for your investments to load.' : 'Kosh couldn’t load your investments just now, so this has no figure.')
      : g.reached ? `Reached${g.currentPaise > g.targetPaise ? `, with ${moneyRound(g.currentPaise - g.targetPaise)} over` : ''}.`
        : `${g.pct}% · ${moneyRound(g.leftPaise)} to go`;
    const pace = unknown || g.reached ? ''
      : g.overdue ? ` · <span class="warning">the date has passed</span>`
        : g.perMonthPaise ? ` · ${esc(moneyRound(g.perMonthPaise))} a month reaches it by ${esc(fullDay(g.by))}` : '';
    const links = [
      g.track === 'manual' ? `<button type="button" class="link-button" data-goal-add="${esc(g.id)}">Add money</button>` : '',
      `<button type="button" class="link-button" data-goal-edit="${esc(g.id)}">Edit</button>`,
      `<button type="button" class="link-button" data-goal-remove="${esc(g.id)}">Remove</button>`
    ].filter(Boolean).join(' · ');
    return `<article class="goal${g.reached ? ' reached' : ''}">
      <div class="loan-head">${logoTile(g.name)}<span class="account-name"><b>${esc(g.name)}</b><small>${esc(goalFollows(g.track))}${g.by ? ` · by ${esc(fullDay(g.by))}` : ''}</small></span><span class="loan-owed"><strong class="figure">${unknown ? '—' : esc(moneyRound(g.currentPaise))}</strong><small>of ${esc(moneyRound(g.targetPaise))}</small></span></div>
      <div class="limit-bar room" role="img" aria-label="${unknown ? 'No figure yet' : `${g.pct}% of the way`}"><span data-grow data-pct="${unknown ? 0 : g.pct}" data-delay="${250 + i * 80}"></span></div>
      <p class="fine-print">${esc(progress)}${pace} <span class="goal-links">· ${links}</span></p>
    </article>`;
  }).join('');
  grow(list, animateNext);
  // Two goals on the same figure each see all of it: say so once.
  const shared = ['bank', 'investments', 'networth'].find((track) => goals.filter((g) => g.track === track).length > 1);
  $('#goalNote').textContent = shared ? `More than one goal follows your ${GOAL_TRACK_LABEL[shared].toLowerCase()}, and each counts all of it.` : '';
}

// --- Other assets -------------------------------------------------------------------------------
const ASSET_KIND = { fd: 'Fixed deposit', gold: 'Gold', property: 'Property', vehicle: 'Vehicle', savings: 'Savings elsewhere', other: 'Other' };
function renderAssets(data) {
  const assets = data.otherAssets ?? [];
  const list = $('#assetList');
  if (!assets.length) {
    list.innerHTML = empty('Add what Kosh can’t see in your alerts, like a fixed deposit, gold or property, and it counts in your net worth.');
    $('#assetNote').textContent = '';
    return;
  }
  const today = istDay(new Date());
  list.innerHTML = assets.map((a) => {
    const old = a.asOf && dayMs(today) - dayMs(a.asOf) > 90 * 864e5;
    return `<div class="account-row asset-row">${logoTile(a.name)}<span class="account-name"><b>${esc(a.name)}</b><small>${esc(ASSET_KIND[a.kind] ?? 'Other')}${a.asOf ? ` · as on ${esc(ymdDate(a.asOf))}` : ''}${old ? ' · <span class="stale">over 3 months old</span>' : ''}</small><small><button type="button" class="link-button" data-asset-edit="${esc(a.id)}">Edit</button> · <button type="button" class="link-button" data-asset-remove="${esc(a.id)}">Remove</button></small></span><strong>${esc(moneyRound(a.valuePaise))}</strong></div>`;
  }).join('');
  const total = assets.reduce((sum, a) => sum + a.valuePaise, 0);
  $('#assetNote').textContent = `${assets.length > 1 ? `Together ${moneyRound(total)}. ` : ''}Kosh can’t see these, so each stays at the value you entered until you change it.`;
  rise(list, animateNext);
}

// --- PPF ----------------------------------------------------------------------------------------
function renderPpf(data) {
  const p = data.ppf;
  $('#ppfAddDeposit').hidden = false;
  $('#ppfSetup').textContent = p && !p.auto ? 'Edit' : 'Set up PPF';
  if (!p) {
    $('#ppfValue').textContent = 'Not set up yet';
    ['#ppfTrend', '#ppfStats', '#ppfRoom', '#ppfDeposits'].forEach((sel) => { $(sel).innerHTML = ''; });
    $('#ppfNote').textContent = 'Set up your PPF with its balance on 31 March from HDFC NetBanking. A new PPF starts by itself from ₹0 with its first transfer: deposits from bank SMS that mention PPF are added by themselves, and you can add others with Add deposit.';
    return;
  }
  countTo($('#ppfValue'), p.balancePaise, moneyRound);
  const trend = $('#ppfTrend');
  trend.className = `trend ${p.accruedPaise ? 'positive' : ''}`;
  trend.innerHTML = p.accruedPaise ? `<b>+${esc(moneyRound(p.accruedPaise))}</b> <span>interest so far this year, credited 31 Mar</span>` : '<span>Interest builds from the end of this month</span>';
  const chips = [[`Deposited FY ${p.fy}`, moneyRound(p.depositedThisFyPaise)], ['Rate', `${p.ratePct}%`]];
  if (p.maturesOn) chips.push(['Matures', fullDay(p.maturesOn)]);
  $('#ppfStats').innerHTML = chips.map(([label, v]) => `<div><span>${esc(label)}</span><strong>${esc(v)}</strong></div>`).join('');
  const used = Math.min(100, (p.depositedThisFyPaise / 15000000) * 100);
  $('#ppfRoom').innerHTML = `<div class="room-line"><span>${p.roomLeftPaise ? `${esc(moneyRound(p.roomLeftPaise))} more can go in this year` : 'This year’s ₹1.5 lakh is in'}</span><span>of ₹1,50,000</span></div><div class="limit-bar room"><span data-grow data-pct="${used.toFixed(2)}" data-delay="250"></span></div>`;
  grow($('#ppfRoom'), animateNext);
  $('#ppfDeposits').innerHTML = p.deposits.length
    ? `<div class="subhead"><h3>Deposits this year</h3></div>${p.deposits.map((d) => `<div class="diff-row"><span>${esc(dayLabel(d.date))}</span><span>${d.source === 'sms' ? 'From bank SMS' : 'Added by you'}${d.source === 'manual' ? ` · <button type="button" class="link-button" data-ppf-deposit-remove="${esc(d.id)}">remove</button>` : ''}</span><strong>${esc(moneyRound(d.paise))}</strong></div>`).join('')}`
    : '';
  const years = p.years.length ? ` Interest credited since then: ${p.years.map((y) => `FY ${y.fy} ${moneyRound(y.interestPaise)}`).join(', ')} (worked out by Kosh).` : '';
  $('#ppfNote').textContent = `${p.auto ? `Started from ₹0 with your first PPF transfer on ${fullDay(p.startedOn)}. If the account held money before that, use Set up PPF.` : `From your balance on ${fullDay(p.balanceOn)}, plus deposits since.`}${years} Interest is an estimate: monthly on the lowest balance between the 5th and the month's end, at ${p.ratePct}%.`;
}

function render(data) {
  lastData = data;
  $('#ask').hidden = !data.categories?.ai;
  renderHero(data);
  renderMetrics(data);
  renderMonthly(data);
  renderChart(data);
  renderCategories(data);
  renderMood(data);
  renderPaidFrom(data);
  renderMerchants(data);
  renderAccounts(data);
  renderActivity(data);
  renderWatch(data);
  renderEpf(data);
  renderPpf(data);
  renderLoans(data);
  renderAssets(data);
  renderGoals();
  renderUpcoming(data);
  renderSavings(data);
  renderReviewBanner(data);
  renderCardBills(data);
  renderNetWorth();
  renderStatements(data);
  $('#appView').classList.remove('is-loading');
  animateNext = false;
  const hour = Number(new Date().toLocaleTimeString('en-GB', { timeZone: IST, hour: '2-digit', hourCycle: 'h23' }));
  const today = new Date().toLocaleDateString('en-IN', { timeZone: IST, weekday: 'long', day: 'numeric', month: 'long' });
  $('#greeting').textContent = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  $('#greeting').append(Object.assign(document.createElement('span'), { className: 'greeting-date', textContent: ` · ${today}` }));
  $('#updatedAt').textContent = `Updated ${new Date(data.generatedAt).toLocaleTimeString('en-IN', { timeZone: IST, hour: 'numeric', minute: '2-digit' })}`;
}

async function load({ quiet = false } = {}) {
  // On a slow first load, show the dashboard's placeholders rather than a blank page.
  const early = revealed ? null : setTimeout(enter, 150);
  $('#refreshBtn').classList.add('busy');
  try {
    const response = await fetch('/api/dashboard', { headers: { Accept: 'application/json' } });
    clearTimeout(early);
    if (response.status === 401) return showLogin();
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load your data.');
    enter();
    render(data);
    if (data.categories?.ai && data.categories.pending) sortNewMerchants();
    loadIntl();
    await loadPortfolio();
    lastLoaded = Date.now();
    if (!quiet) toast('Up to date');
  } catch (error) {
    clearTimeout(early);
    enter();
    toast(error.message || 'Could not load your data.');
  } finally {
    $('#refreshBtn').classList.remove('busy');
  }
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('#loginBtn');
  button.disabled = true;
  $('#loginError').textContent = '';
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('#password').value })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Sign-in failed.');
    $('#password').value = '';
    await load({ quiet: true });
  } catch (error) {
    $('#loginError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll('[data-action="logout"]').forEach((button) => button.addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  // Clear rendered figures so they aren't left in the page behind the login screen.
  ['#askResult', '#accountsList', '#cardStack', '#cardNote', '#transactionsList', '#merchantList', '#spendChart', '#monthlyChart', '#paidFrom', '#statementList', '#heroSplit', '#categoryBreakdown', '#categoryFoot', '#flowLegend', '#intlOpen', '#intlClosed', '#intlEtfs'].forEach((s) => { $(s).innerHTML = ''; });
  intlState.held = new Set();
  ['#heroSpent', '#heroReceived', '#balanceValue', '#todayValue', '#biggestValue'].forEach((s) => countTo($(s), null));
  ['#heroCount', '#heroTrend', '#heroNote', '#monthReadout', '#dailyReadout'].forEach((s) => { $(s).textContent = ''; });
  clearPortfolio();
  clearEpf();
  animateNext = true;
  animatePortfolio = true;
  $('#appView').classList.add('is-loading');
  $('#portfolio').classList.add('is-loading');
  showLogin();
}));

// --- Ask Kosh ---------------------------------------------------------------------------------
// The question goes to Gemini only to be turned into a lookup; the lookup runs on the server.

const groupLabel = (groupBy, g) => (groupBy === 'category' ? (g.key === 'cardbill' ? 'Card bills' : g.key === 'income' ? 'Money in' : categoryLabel(g.key)) : g.label);
const askDay = (ymd) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' });

// An answer written as chat text (the same words the WhatsApp bot sends): *bold*, _a note_, "• " lists.
function textAnswer(text) {
  const inline = (line) => esc(line).replace(/\*([^*]+)\*/g, '<b>$1</b>');
  const parts = [];
  let items = [];
  const flush = () => { if (items.length) parts.push(`<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`); items = []; };
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('• ')) { items.push(inline(line.slice(2))); continue; }
    flush();
    if (!line) continue;
    const note = /^_(.+)_$/.exec(line);
    const headline = /^\*([^*]+)\*$/.exec(line);
    parts.push(note ? `<p class="fine-print">${inline(note[1])}</p>` : headline && !parts.length ? `<p class="ask-headline">${esc(headline[1])}</p>` : `<p>${inline(line)}</p>`);
  }
  flush();
  return parts.join('');
}

function renderAnswer(a) {
  const box = $('#askResult');
  if (a.error) { box.innerHTML = `<p class="ask-error">${esc(a.error)}</p>`; return; }
  if (typeof a.text === 'string') { box.innerHTML = `<div class="ask-answer ask-text">${textAnswer(a.text)}</div>`; return; }
  const f = a.filters;
  const chips = [
    `${askDay(f.from)} – ${askDay(f.to)}`,
    f.category !== 'any' ? categoryLabel(f.category) : null,
    f.merchant ? `“${f.merchant}”` : null,
    f.account !== 'any' ? (f.account === 'card' ? 'Credit cards' : 'Bank accounts') : null
  ].filter(Boolean).map((c) => `<span>${esc(c)}</span>`).join('');
  const noun = a.metric === 'received' ? 'credit' : 'payment';
  const plural = (n) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  let headline = '';
  if (!a.count) headline = `<p class="ask-figure">Nothing found</p><p class="ask-sub">No ${noun}s match in this period.</p>`;
  else if (a.metric === 'count') headline = `<p class="ask-figure figure">${esc(plural(a.count))}</p><p class="ask-sub">${esc(moneyRound(a.totalPaise))} in total</p>`;
  else if (a.metric === 'biggest' || a.metric === 'list') headline = `<p class="ask-sub">${esc(plural(a.count))} · ${esc(moneyRound(a.totalPaise))} in total</p>`;
  else headline = `<p class="ask-figure figure">${esc(moneyRound(a.totalPaise))}</p><p class="ask-sub">${a.metric === 'received' ? 'received' : 'spent'} across ${esc(plural(a.count))}</p>`;

  let detail = '';
  if (a.groups?.length) {
    const top = Math.max(...a.groups.map((g) => (a.metric === 'count' ? g.count : g.amountPaise)), 1);
    detail = `<ul class="ask-groups">${a.groups.map((g) => {
      const value = a.metric === 'count' ? g.count : g.amountPaise;
      const cls = a.groupBy === 'category' ? ` cat-${esc(g.key)}` : '';
      return `<li class="${cls.trim()}"><span>${esc(groupLabel(a.groupBy, g))}</span><b>${esc(a.metric === 'count' ? plural(g.count) : moneyRound(g.amountPaise))}</b><i><em data-pct="${((value / top) * 100).toFixed(1)}"></em></i></li>`;
    }).join('')}</ul>`;
  } else if (a.payments?.length) {
    detail = `<ul class="ask-payments">${a.payments.map((p) => `<li><span>${esc(p.merchant)}<small>${esc(askDay(p.date))}${p.card ? ' · card' : ''}${p.category ? ` · ${esc(p.category === 'cardbill' ? 'Card bill' : categoryLabel(p.category))}` : ''}</small></span><b>${esc(money(p.amountPaise))}</b></li>`).join('')}</ul>`;
  }
  const partial = a.partial ? `<p class="fine-print">Your records start on ${esc(askDay(a.dataFrom))}, so earlier dates aren't included.</p>` : '';
  box.innerHTML = `<div class="ask-answer"><p class="eyebrow">${esc(a.title || 'Answer')}</p><div class="ask-chips">${chips}</div>${headline}${detail}${partial}</div>`;
  box.querySelectorAll('[data-pct]').forEach((el) => el.style.setProperty('width', `${el.dataset.pct}%`));
}

async function askKosh(question) {
  const text = question.trim();
  if (!text) return;
  const button = $('#askBtn');
  button.disabled = true;
  button.textContent = 'Asking…';
  $('#askResult').innerHTML = '<p class="ask-sub">Working it out…</p>';
  try {
    const response = await fetch('/api/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'ask', question: text }) });
    if (response.status === 401) return showLogin();
    renderAnswer(await response.json().catch(() => ({ error: 'Something went wrong. Try again.' })));
  } catch {
    renderAnswer({ error: "Couldn't reach Kosh. Check your connection." });
  } finally {
    button.disabled = false;
    button.textContent = 'Ask';
  }
}

$('#askForm').addEventListener('submit', (event) => { event.preventDefault(); askKosh($('#askInput').value); });
$('#askSuggest').addEventListener('click', (event) => {
  const button = event.target.closest('[data-ask]');
  if (!button) return;
  $('#askInput').value = button.dataset.ask;
  askKosh(button.dataset.ask);
});

// --- Portfolio dialogs ------------------------------------------------------------------------

document.querySelectorAll('[data-open]').forEach((button) => button.addEventListener('click', () => {
  const dialog = document.getElementById(button.dataset.open);
  dialog.querySelector('form').reset();
  dialog.querySelector('.login-error').textContent = '';
  dialog.showModal();
}));
document.querySelectorAll('dialog [data-close]').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));

// --- Budget form --------------------------------------------------------------------------------
$('#categoryBreakdown').addEventListener('click', (event) => {
  const button = event.target.closest('[data-budget]');
  if (!button) return;
  const id = button.dataset.budget;
  const b = budgetOf(id);
  $('#budgetForm').reset();
  $('#budgetError').textContent = '';
  $('#budgetCategory').value = id;
  $('#budgetTitle').textContent = `${categoryLabel(id)} budget`;
  $('#budgetAmount').value = b ? Math.round(b.budgetPaise / 100) : '';
  $('#budgetHint').textContent = b?.suggestedPaise
    ? `Suggested ${moneyRound(b.suggestedPaise)} a month: your average over the last ${b.basedOn === 1 ? 'full month' : `${b.basedOn} full months`}, rounded up.${b.custom ? ' You have set your own.' : ''}`
    : 'No suggestion yet: Kosh needs a full month of spending in this category first.';
  $('#budgetReset').hidden = !b?.custom;
  $('#budgetDialog').showModal();
});
$('#budgetForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveWealth({ button: $('#budgetSubmit'), error: $('#budgetError'), body: { action: 'budget', category: $('#budgetCategory').value, monthlyPaise: toPaise($('#budgetAmount').value) } });
});
$('#budgetReset').addEventListener('click', () => {
  saveWealth({ button: $('#budgetReset'), error: $('#budgetError'), body: { action: 'budget', category: $('#budgetCategory').value, monthlyPaise: null }, busy: 'Resetting…' });
});

// --- PPF and loan forms -------------------------------------------------------------------------
const toPaise = (value) => Math.round(Number(value) * 100);
const fromPaise = (paise) => String(paise / 100);
async function saveWealth({ button, error, body, busy = 'Saving…' }) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busy;
  error.textContent = '';
  try {
    const result = await postDashboard(body);
    button.closest('dialog').close();
    if (!result) return;
    toast(result.message);
    await load({ quiet: true });
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

// The latest 31 March that has passed: the balance HDFC shows on the PPF passbook's year-end line.
const lastMarch31 = () => {
  const today = istDay(new Date());
  const year = Number(today.slice(0, 4));
  return today >= `${year}-04-01` ? `${year}-03-31` : `${year - 1}-03-31`;
};
$('#ppfSetup').addEventListener('click', () => {
  const p = lastData?.ppf;
  $('#ppfYear').value = (p?.balanceOn ?? lastMarch31()).slice(0, 4);
  $('#ppfBalance').value = p ? fromPaise(p.balanceOnPaise) : '';
  $('#ppfOpened').value = p?.openedOn ?? '';
  $('#ppfRate').value = p?.ratePct ?? 7.1;
  $('#ppfRemove').hidden = !p || p.auto;
});
$('#ppfForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveWealth({ button: $('#ppfSubmit'), error: $('#ppfError'), body: { action: 'ppf', balancePaise: toPaise($('#ppfBalance').value), balanceOn: `${$('#ppfYear').value}-03-31`, openedOn: $('#ppfOpened').value || null, ratePct: Number($('#ppfRate').value) } });
});
$('#ppfRemove').addEventListener('click', () => {
  if (!confirm('Remove your PPF from Kosh? Deposits you added by hand go too.')) return;
  saveWealth({ button: $('#ppfRemove'), error: $('#ppfError'), body: { action: 'ppf-remove' }, busy: 'Removing…' });
});
$('#ppfAddDeposit').addEventListener('click', () => { $('#ppfDepositDate').value = istDay(new Date()); });
$('#ppfDepositForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveWealth({ button: $('#ppfDepositSubmit'), error: $('#ppfDepositError'), body: { action: 'ppf-deposit', date: $('#ppfDepositDate').value, paise: toPaise($('#ppfDepositAmount').value), ...(lastData?.ppf?.auto ? { startOn: lastData.ppf.balanceOn, openedOn: lastData.ppf.openedOn } : {}) } });
});
$('#ppfDeposits').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-ppf-deposit-remove]');
  if (!button) return;
  button.disabled = true;
  try {
    const result = await postDashboard({ action: 'ppf-deposit-remove', id: button.dataset.ppfDepositRemove });
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) { toast(err.message); button.disabled = false; }
});

// --- Transactions: search, filters, more ---------------------------------------------------------
let listTimer = null;
const listChanged = () => {
  if (!lastData) return;
  // Back to the newest few when everything is cleared; otherwise ask the server.
  if (!listFilter()) { listState.seq += 1; listState.rows = null; $('#transactionsList').classList.remove('busy'); drawList(lastData); $('#transactionsList').scrollTop = 0; return; }
  fetchList();
};
$('#listSearch').addEventListener('input', () => { clearTimeout(listTimer); listTimer = setTimeout(listChanged, 300); });
['#listMonth', '#listCategory', '#listAccount', '#listKind', '#listTag'].forEach((id) => $(id).addEventListener('change', listChanged));
// A tag on a row narrows the list to that tag.
$('#transactionsList').addEventListener('click', (event) => {
  const chip = event.target.closest('.tag-chip[data-tag]');
  if (!chip || ![...$('#listTag').options].some((o) => o.value === chip.dataset.tag)) return;
  $('#listTag').value = chip.dataset.tag;
  listChanged();
});
// What the search and filters show (everything, when there are none) as a CSV file.
$('#listExport').addEventListener('click', async () => {
  const button = $('#listExport');
  button.disabled = true;
  button.textContent = 'Exporting…';
  try {
    const result = await postDashboard({ action: 'export', ...(listFilter() ?? {}) });
    if (!result) return;
    if (!result.count) { toast('Nothing to export.'); return; }
    const url = URL.createObjectURL(new Blob([result.csv], { type: 'text/csv;charset=utf-8' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: result.filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`Exported ${result.count} transaction${result.count === 1 ? '' : 's'}`);
  } catch (err) { toast(err.message); } finally {
    button.disabled = false;
    button.textContent = 'Export as CSV';
  }
});
$('#listFilters').addEventListener('submit', (event) => { event.preventDefault(); clearTimeout(listTimer); listChanged(); });
$('#listMore').addEventListener('click', () => { if (lastData) fetchList({ append: listState.rows !== null }); });
$('#listSummary').addEventListener('click', (event) => {
  if (!event.target.closest('#listClear')) return;
  $('#listFilters').reset();
  listChanged();
});

// --- Add a transaction by hand ------------------------------------------------------------------
let txAccounts = [];
function fillTxAccounts() {
  const credit = $('#txKind').value === 'credit';
  const keep = $('#txAccount').value;
  // Money received goes to cash or a bank account, never a card. A card known only from statement
  // emails has no alerts to sit beside, so it isn't offered.
  txAccounts = (lastData?.accounts ?? []).filter((a) => !a.fromStatements && a.bank !== 'Cash' && !(credit && a.card));
  $('#txAccount').innerHTML = `<option value="cash">Cash</option>${txAccounts.map((a, i) => `<option value="${i}">${esc(accountName(a))}${a.card ? ' (card)' : ''}</option>`).join('')}`;
  if ([...$('#txAccount').options].some((o) => o.value === keep)) $('#txAccount').value = keep;
  $('#txMerchantLabel').textContent = credit ? 'Received from' : 'Paid to';
  $('#txAccountLabel').textContent = credit ? 'Received in' : 'Paid from';
  $('#txCategoryField').hidden = credit;
}
// Offered only after Kosh says it seems to have the payment already.
const hideTxForce = () => { $('#txForceField').hidden = true; $('#txForce').checked = false; };
const TX_COPY = $('#txCopy').textContent;
// How the payment being edited is filed for itself alone ("auto" when the name decides). The form's
// category is only sent when you change it, so an edit never refiles a payment by accident.
let txCategoryWas = 'auto';
// The form as a blank "Add", or filled from a hand-added payment to correct it.
function setTxForm(t = null) {
  $('#txTitle').textContent = t ? 'Edit transaction' : 'Add a transaction';
  $('#txCopy').textContent = t ? 'Correct anything about this payment. Its note and tags stay with it.' : TX_COPY;
  $('#txSubmit').textContent = t ? 'Save' : 'Add';
  $('#txId').value = t?.id ?? '';
  $('#txCategory').innerHTML = `<option value="auto">Automatic (from the name)</option>${CATEGORIES.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}${KEPT_APART.has(id) ? ' (not spending)' : ''}</option>`).join('')}`;
  const today = istDay(new Date());
  $('#txDate').max = today;
  $('#txDate').value = t ? istDay(t.receivedAt) : today;
  $('#txKind').value = t?.kind ?? 'debit';
  $('#txAmount').value = t ? fromPaise(t.amountPaise) : '';
  $('#txMerchant').value = t?.merchant ?? '';
  hideTxForce();
  fillTxAccounts();
  if (t) {
    const at = txAccounts.findIndex((a) => a.bank === t.bank && Boolean(a.card) === Boolean(t.card) && (!a.accountHint || !t.accountHint || a.accountHint.endsWith(t.accountHint) || t.accountHint.endsWith(a.accountHint)));
    $('#txAccount').value = t.bank === 'Cash' || at < 0 ? 'cash' : String(at);
  }
  txCategoryWas = t && ['once', 'picked'].includes(t.categorySource) && CATEGORY.has(t.category) ? t.category : 'auto';
  $('#txCategory').value = txCategoryWas;
}
// A payment by its id, from whatever the panel is showing.
const findTx = (id) => [...(listState.rows ?? []), ...(lastData?.recent ?? []), ...(lastData?.manual ?? [])].find((t) => t.id === id) ?? null;
document.querySelector('[data-open="txDialog"]').addEventListener('click', () => setTxForm(null));
$('#txKind').addEventListener('change', fillTxAccounts);
$('#txForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const picked = txAccounts[Number($('#txAccount').value)];
  const credit = $('#txKind').value === 'credit';
  const button = $('#txSubmit');
  const id = $('#txId').value;
  // Editing: the category goes along only if you changed it.
  const category = credit ? 'auto' : $('#txCategory').value;
  button.disabled = true;
  button.textContent = id ? 'Saving…' : 'Adding…';
  $('#txError').textContent = '';
  try {
    const result = await postDashboard({ action: id ? 'tx-edit' : 'tx-add', ...(id ? { id } : {}), kind: $('#txKind').value, amountPaise: toPaise($('#txAmount').value), merchant: $('#txMerchant').value.trim(), date: $('#txDate').value, account: $('#txAccount').value === 'cash' || !picked ? 'cash' : { bank: picked.bank, accountHint: picked.accountHint ?? null, card: Boolean(picked.card) }, ...(id && !credit && category === txCategoryWas ? {} : { category }), force: $('#txForce').checked });
    $('#txDialog').close();
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) {
    $('#txError').textContent = err.message;
    if (err.data?.duplicate) $('#txForceField').hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = id ? 'Save' : 'Add';
  }
});
['#txKind', '#txAmount', '#txDate', '#txAccount'].forEach((id) => $(id).addEventListener('change', hideTxForce));
$('#transactionsList').addEventListener('click', async (event) => {
  const edit = event.target.closest('[data-tx-edit]');
  if (edit) {
    const t = findTx(edit.dataset.txEdit);
    if (!t) return;
    const dialog = $('#txDialog');
    dialog.querySelector('form').reset();
    $('#txError').textContent = '';
    setTxForm(t);
    dialog.showModal();
    return;
  }
  const remove = event.target.closest('[data-tx-remove]');
  if (!remove || !confirm('Remove this transaction? Only ones you added by hand can be removed.')) return;
  remove.disabled = true;
  try {
    const result = await postDashboard({ action: 'tx-remove', id: remove.dataset.txRemove });
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) { toast(err.message); remove.disabled = false; }
});

// --- A note and tags on a payment -----------------------------------------------------------------
const tagsTyped = () => $('#noteTags').value.split(',').map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean);
function drawNotePicks() {
  const typed = new Set(tagsTyped().map((tag) => tag.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')));
  $('#notePicks').innerHTML = (lastData?.txTags ?? []).slice(0, 12).map((tag) => `<button type="button" class="tag-chip" data-pick-tag="${esc(tag)}" aria-pressed="${typed.has(tag)}">#${esc(tag)}</button>`).join('');
}
$('#transactionsList').addEventListener('click', (event) => {
  const name = event.target.closest('[data-tx-note]');
  const t = name && findTx(name.dataset.txNote);
  if (!t) return;
  const dialog = $('#noteDialog');
  dialog.querySelector('form').reset();
  $('#noteError').textContent = '';
  $('#noteId').value = t.id;
  $('#noteTitle').textContent = t.merchant;
  $('#noteCopy').textContent = `${t.kind === 'credit' ? '+' : '−'}${money(t.amountPaise)} · ${t.fromStatement ? shortDate(t.receivedAt) : when(t.receivedAt)} · ${accountName(t)}`;
  $('#noteText').value = t.note ?? '';
  $('#noteTags').value = (t.tags ?? []).join(', ');
  $('#noteClear').hidden = !(t.note || t.tags?.length);
  drawNotePicks();
  dialog.showModal();
});
$('#noteTags').addEventListener('input', drawNotePicks);
// A tag you have used before: one tap adds it, another takes it out.
$('#notePicks').addEventListener('click', (event) => {
  const pick = event.target.closest('[data-pick-tag]');
  if (!pick) return;
  const tags = tagsTyped();
  const at = tags.findIndex((tag) => tag.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-') === pick.dataset.pickTag);
  if (at >= 0) tags.splice(at, 1); else tags.push(pick.dataset.pickTag);
  $('#noteTags').value = tags.join(', ');
  drawNotePicks();
});
const saveNote = (note, tags) => saveWealth({ button: $('#noteSubmit'), error: $('#noteError'), body: { action: 'tx-note', id: $('#noteId').value, note, tags } });
$('#noteForm').addEventListener('submit', (event) => { event.preventDefault(); saveNote($('#noteText').value, $('#noteTags').value); });
$('#noteClear').addEventListener('click', () => saveNote('', ''));

// --- Goals: the form, adding money, removing ------------------------------------------------------
const GOAL_HINT = {
  manual: 'You keep this one current: use Add money on the goal whenever you put something towards it.',
  bank: 'Kosh uses the total in your bank accounts (cash in hand is not included). Other goals that follow it count the same money.',
  investments: 'Kosh uses the current value of your funds and stocks. Other goals that follow it count the same money.',
  networth: 'Kosh uses your net worth: everything you own less what you owe.'
};
const goalTrackChanged = () => {
  const track = $('#goalTrack').value;
  $('#goalSavedField').hidden = track !== 'manual';
  $('#goalTrackHint').textContent = GOAL_HINT[track] ?? '';
};
const fillGoal = (goal) => {
  $('#goalTitle').textContent = goal ? 'Edit goal' : 'Add a goal';
  $('#goalId').value = goal?.id ?? '';
  $('#goalName').value = goal?.name ?? '';
  $('#goalTarget').value = goal ? fromPaise(goal.targetPaise) : '';
  const today = istDay(new Date());
  // A new date must be ahead; a goal that has run past its date may keep it while you edit the rest.
  if (goal?.by && goal.by <= today) $('#goalBy').removeAttribute('min');
  else $('#goalBy').min = new Date(dayMs(today) + 864e5).toISOString().slice(0, 10);
  $('#goalBy').value = goal?.by ?? '';
  $('#goalTrack').value = goal?.track ?? 'manual';
  $('#goalSaved').value = goal?.track === 'manual' && goal.savedPaise ? fromPaise(goal.savedPaise) : '';
  goalTrackChanged();
};
$('#goalTrack').addEventListener('change', goalTrackChanged);
document.querySelector('[data-open="goalDialog"]').addEventListener('click', () => fillGoal(null));
$('#goalList').addEventListener('click', async (event) => {
  const find = (id) => (lastData?.goals ?? []).find((g) => g.id === id);
  const edit = event.target.closest('[data-goal-edit]');
  if (edit) {
    $('#goalForm').reset();
    $('#goalError').textContent = '';
    fillGoal(find(edit.dataset.goalEdit));
    $('#goalDialog').showModal();
    return;
  }
  const add = event.target.closest('[data-goal-add]');
  if (add) {
    const goal = find(add.dataset.goalAdd);
    if (!goal) return;
    $('#goalAddForm').reset();
    $('#goalAddError').textContent = '';
    $('#goalAddId').value = goal.id;
    $('#goalAddTitle').textContent = goal.name;
    $('#goalAddCopy').textContent = `${moneyRound(goal.savedPaise)} set aside of ${moneyRound(goal.targetPaise)}.`;
    $('#goalAddDialog').showModal();
    return;
  }
  const remove = event.target.closest('[data-goal-remove]');
  if (!remove || !confirm('Remove this goal? Nothing else changes.')) return;
  remove.disabled = true;
  try {
    const result = await postDashboard({ action: 'goal-remove', id: remove.dataset.goalRemove });
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) { toast(err.message); remove.disabled = false; }
});
$('#goalForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const track = $('#goalTrack').value;
  saveWealth({ button: $('#goalSubmit'), error: $('#goalError'), body: { action: 'goal', id: $('#goalId').value || undefined, name: $('#goalName').value.trim(), targetPaise: toPaise($('#goalTarget').value), by: $('#goalBy').value || null, track, savedPaise: track === 'manual' ? toPaise($('#goalSaved').value || 0) : undefined } });
});
$('#goalAddForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const paise = toPaise($('#goalAddAmount').value);
  saveWealth({ button: $('#goalAddSubmit'), error: $('#goalAddError'), body: { action: 'goal-add', id: $('#goalAddId').value, paise: $('#goalAddWay').value === 'out' ? -paise : paise } });
});

// --- Other assets and cash in hand ----------------------------------------------------------------
const fillAsset = (asset) => {
  $('#assetTitle').textContent = asset ? 'Update asset' : 'Add an asset';
  $('#assetId').value = asset?.id ?? '';
  $('#assetName').value = asset?.name ?? '';
  $('#assetKind').value = asset?.kind ?? 'fd';
  $('#assetValue').value = asset ? fromPaise(asset.valuePaise) : '';
  const today = istDay(new Date());
  $('#assetAsOf').max = today;
  // Updating is usually a new value as on today.
  $('#assetAsOf').value = today;
};
document.querySelector('[data-open="assetDialog"]').addEventListener('click', () => fillAsset(null));
$('#assetList').addEventListener('click', async (event) => {
  const edit = event.target.closest('[data-asset-edit]');
  if (edit) {
    const dialog = $('#assetDialog');
    dialog.querySelector('form').reset();
    $('#assetError').textContent = '';
    fillAsset((lastData?.otherAssets ?? []).find((a) => a.id === edit.dataset.assetEdit));
    dialog.showModal();
    return;
  }
  const remove = event.target.closest('[data-asset-remove]');
  if (!remove || !confirm('Remove this from Kosh? Your net worth will no longer count it.')) return;
  remove.disabled = true;
  try {
    const result = await postDashboard({ action: 'asset-remove', id: remove.dataset.assetRemove });
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) { toast(err.message); remove.disabled = false; }
});
$('#assetForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveWealth({ button: $('#assetSubmit'), error: $('#assetError'), body: { action: 'asset', id: $('#assetId').value || undefined, name: $('#assetName').value.trim(), kind: $('#assetKind').value, valuePaise: toPaise($('#assetValue').value), asOf: $('#assetAsOf').value } });
});

$('#cashOpen').addEventListener('click', () => {
  const cash = (lastData?.accounts ?? []).find((a) => a.bank === 'Cash' && !a.card);
  const kept = Boolean(lastData?.cashKept);
  $('#cashAmount').value = kept && cash?.balancePaise > 0 ? fromPaise(cash.balancePaise) : '';
  $('#cashStop').hidden = !kept;
});
$('#cashForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveWealth({ button: $('#cashSubmit'), error: $('#cashError'), body: { action: 'cash', balancePaise: toPaise($('#cashAmount').value) } });
});
$('#cashStop').addEventListener('click', async () => {
  if (!confirm('Stop keeping a cash balance? ATM withdrawals go back to being filed as before.')) return;
  try {
    const result = await postDashboard({ action: 'cash-remove' });
    $('#cashDialog').close();
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) { $('#cashError').textContent = err.message; }
});

const fillLoan = (loan) => {
  $('#loanTitle').textContent = loan ? 'Update loan' : 'Add a loan';
  $('#loanId').value = loan?.id ?? '';
  $('#loanLender').value = loan?.lender ?? 'ICICI';
  $('#loanKind').value = loan?.kind ?? 'personal';
  // Editing corrects what was entered, so the EMIs since then are still worked out.
  $('#loanOutstanding').value = loan ? fromPaise(loan.asOfOutstandingPaise) : '';
  $('#loanAsOf').value = loan?.asOf ?? '';
  $('#loanRate').value = loan?.ratePct ?? '';
  $('#loanEmi').value = loan ? fromPaise(loan.emiPaise) : '';
  $('#loanDay').value = loan?.emiDay ?? '';
};
document.querySelector('[data-open="loanDialog"]').addEventListener('click', () => fillLoan(null));
$('#loanList').addEventListener('click', async (event) => {
  const edit = event.target.closest('[data-loan-edit]');
  if (edit) {
    const dialog = $('#loanDialog');
    dialog.querySelector('form').reset();
    $('#loanError').textContent = '';
    fillLoan((lastData?.loans ?? []).find((l) => l.id === edit.dataset.loanEdit));
    dialog.showModal();
    return;
  }
  const remove = event.target.closest('[data-loan-remove]');
  if (!remove || !confirm('Remove this loan from Kosh?')) return;
  remove.disabled = true;
  try {
    const result = await postDashboard({ action: 'loan-remove', id: remove.dataset.loanRemove });
    if (result) { toast(result.message); await load({ quiet: true }); }
  } catch (err) { toast(err.message); remove.disabled = false; }
});
$('#loanForm').addEventListener('submit', (event) => {
  event.preventDefault();
  saveWealth({
    button: $('#loanSubmit'),
    error: $('#loanError'),
    body: { action: 'loan', id: $('#loanId').value || undefined, lender: $('#loanLender').value.trim(), kind: $('#loanKind').value, outstandingPaise: toPaise($('#loanOutstanding').value), asOf: $('#loanAsOf').value, ratePct: Number($('#loanRate').value), emiPaise: toPaise($('#loanEmi').value), emiDay: Number($('#loanDay').value) }
  });
});

const MAX_CAS_BYTES = 3 * 1024 * 1024;
const readAsBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
  reader.onerror = () => reject(new Error("Couldn't read that file."));
  reader.readAsDataURL(file);
});

async function submitForm({ button, error, request, onDone }) {
  button.disabled = true;
  error.textContent = '';
  try {
    const response = await request();
    const result = await response.json().catch(() => ({}));
    if (response.status === 401) { button.closest('dialog').close(); return showLogin(); }
    if (!response.ok) throw new Error(result.error || 'Something went wrong. Try again.');
    button.closest('dialog').close();
    onDone(result);
    await loadPortfolio();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

$('#casForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const file = $('#casFile').files[0];
  if (!file) return;
  if (file.size > MAX_CAS_BYTES) { $('#casError').textContent = 'That file is over 3 MB. CAS PDFs are usually much smaller.'; return; }
  const password = $('#casPassword').value;
  $('#casSubmit').textContent = 'Reading…';
  submitForm({
    button: $('#casSubmit'),
    error: $('#casError'),
    request: async () => fetch('/api/cas', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password, pdf: await readAsBase64(file) }) }),
    onDone: (r) => toast(`Saved ${r.schemes} fund${r.schemes === 1 ? '' : 's'} from your CAS`)
  }).finally(() => { $('#casSubmit').textContent = 'Upload'; $('#casPassword').value = ''; });
});

$('#stockForm').addEventListener('submit', (event) => {
  event.preventDefault();
  submitForm({
    button: $('#stockSubmit'),
    error: $('#stockError'),
    request: () => fetch('/api/portfolio', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: $('#stockSymbol').value, quantity: $('#stockQty').value, avgPrice: $('#stockAvg').value }) }),
    onDone: (r) => toast(`Saved ${r.name}`)
  });
});

$('#portfolio').addEventListener('click', async (event) => {
  const editButton = event.target.closest('[data-edit-holding]');
  if (editButton) {
    const dialog = $('#stockDialog');
    dialog.querySelector('form').reset();
    $('#stockError').textContent = '';
    $('#stockSymbol').value = editButton.dataset.symbol;
    $('#stockQty').value = editButton.dataset.units === '0' ? '' : editButton.dataset.units;
    dialog.showModal();
    $('#stockQty').focus();
    return;
  }
  const resetButton = event.target.closest('[data-reset-holding]');
  const fundsButton = event.target.closest('[data-action="remove-funds"]');
  if (!resetButton && !fundsButton) return;
  const query = resetButton ? `holding=${encodeURIComponent(resetButton.dataset.resetHolding)}` : 'funds=all';
  if (fundsButton && !window.confirm('Remove the funds from your uploaded CAS? You can upload it again any time.')) return;
  const response = await fetch(`/api/portfolio?${query}`, { method: 'DELETE' }).catch(() => null);
  if (response?.status === 401) return showLogin();
  toast(response?.ok ? (resetButton ? 'Edit undone' : 'Removed') : "Couldn't do that. Try again.");
  await loadPortfolio();
});

$('#refreshBtn').addEventListener('click', () => load());

// Spending flow: split the bars by category or by account.
document.querySelector('#spending .toggle').addEventListener('click', (event) => {
  const button = event.target.closest('[data-split]');
  if (!button || button.dataset.split === flowSplit || !lastData) return;
  flowSplit = button.dataset.split;
  document.querySelectorAll('#spending .toggle [data-split]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
  renderMonthly(lastData, true);
});

// Category tags: tap one to file that merchant (every payment, past and future) under another
// category, or, from a payment in the Transactions list, only that payment.
let categoryTarget = null;
function setCategoryScope(scope) {
  categoryTarget.scope = scope;
  $('#categoryScope').querySelectorAll('[data-scope]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.scope === scope)));
  // "Use automatic" undoes your own choice at the level shown.
  $('#categoryAuto').hidden = categoryTarget.source !== (scope === 'one' ? 'once' : 'you');
  $('#categoryFine').textContent = scope === 'one'
    ? "Applies to this payment only. Investments and Self transfers aren't counted as spending."
    : "Applies to every payment to this merchant, past and future. Investments and Self transfers aren't counted as spending.";
}
$('#categoryScope').addEventListener('click', (event) => {
  const button = event.target.closest('[data-scope]');
  if (button && categoryTarget) setCategoryScope(button.dataset.scope);
});
document.addEventListener('click', (event) => {
  const tag = event.target.closest('button.cat-tag[data-merchant]');
  if (!tag) return;
  const { merchant, category, source, tx } = tag.dataset;
  categoryTarget = { merchant, category, source, tx: tx || null };
  $('#categoryMerchant').textContent = merchant;
  $('#categoryNow').textContent = source
    ? `Now: ${categoryLabel(category)}, ${SOURCE_TEXT[source] ?? 'automatic'}.`
    : 'Not recognised yet, so it is in Other. Pick where it belongs.';
  $('#categoryPicks').innerHTML = CATEGORIES.map(([id, label]) => `<button type="button" class="cat-${esc(id)}" data-pick="${esc(id)}" aria-pressed="${id === category && source ? 'true' : 'false'}"><i></i><span>${esc(label)}${KEPT_APART.has(id) ? '<small>not spending</small>' : ''}</span></button>`).join('');
  $('#categoryScope').hidden = !tx;
  setCategoryScope(tx && source === 'once' ? 'one' : 'merchant');
  $('#categoryError').textContent = '';
  $('#categoryDialog').showModal();
});

async function saveCategory(category) {
  if (!categoryTarget) return;
  const picks = $('#categoryPicks');
  picks.classList.add('busy');
  $('#categoryError').textContent = '';
  try {
    const response = await fetch('/api/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(categoryTarget.scope === 'one' ? { id: categoryTarget.tx, category } : { merchant: categoryTarget.merchant, category }) });
    if (response.status === 401) { $('#categoryDialog').close(); return showLogin(); }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Couldn't save that. Try again.");
    $('#categoryDialog').close();
    const what = categoryTarget.scope === 'one' ? 'This payment' : categoryTarget.merchant;
    toast(category === 'auto' ? `${what} is back to automatic` : `${what} → ${categoryLabel(category)}`);
    await load({ quiet: true });
  } catch (error) {
    $('#categoryError').textContent = error.message;
  } finally {
    picks.classList.remove('busy');
  }
}
$('#categoryPicks').addEventListener('click', (event) => {
  const pick = event.target.closest('[data-pick]');
  if (pick) saveCategory(pick.dataset.pick);
});
$('#categoryAuto').addEventListener('click', () => saveCategory('auto'));
$('#categoryForm').addEventListener('submit', (event) => event.preventDefault());

// Charts: tap a month for its breakdown; hover or drag across the daily line to read any day.
$('#monthlyChart').addEventListener('click', (event) => {
  const button = event.target.closest('.month');
  if (!button) return;
  selectedMonth = button.dataset.month;
  $('#monthlyChart').querySelectorAll('.month').forEach((b) => {
    b.classList.toggle('selected', b === button);
    b.setAttribute('aria-pressed', String(b === button));
  });
  showMonth();
});
const dailyAt = (event) => {
  const stage = $('#spendChart .daily-stage');
  if (!stage || daily.days.length < 2) return;
  const box = stage.getBoundingClientRect();
  pointDaily(Math.round(((event.clientX - box.left) / box.width) * (daily.days.length - 1)));
};
$('#spendChart').addEventListener('pointermove', dailyAt);
$('#spendChart').addEventListener('pointerdown', dailyAt);
$('#spendChart').addEventListener('pointerleave', () => pointDaily(daily.last, true));

// Wallet: open a card by tapping it (or Enter/Space); the open card tilts toward a mouse pointer.
$('#cardStack').addEventListener('click', (event) => openCard(event.target.closest('.credit-card')));
$('#cardStack').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = event.target.closest('.credit-card');
  if (!card) return;
  event.preventDefault();
  openCard(card);
});
$('#cardStack').addEventListener('pointermove', (event) => {
  const card = event.target.closest('.credit-card.active');
  const open = $('#cardStack .credit-card.active');
  if (!card) { open?.style.removeProperty('--rx'); open?.style.removeProperty('--ry'); return; }
  if (event.pointerType !== 'mouse' || calm()) return;
  const box = card.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  card.style.setProperty('--rx', `${((0.5 - y) * 7).toFixed(2)}deg`);
  card.style.setProperty('--ry', `${((x - 0.5) * 9).toFixed(2)}deg`);
  card.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
  card.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
});
$('#cardStack').addEventListener('pointerleave', () => {
  $('#cardStack').querySelectorAll('.credit-card').forEach((c) => ['--rx', '--ry'].forEach((v) => c.style.removeProperty(v)));
});

// Tabbed panels (Investments): the bar shows one view at a time and remembers it.
// A view that has no data (its pane is [hidden], like Fund scan without funds) loses its tab.
function setupTabs(panel) {
  const bar = panel.querySelector('.tabbar');
  const tabs = [...bar.querySelectorAll('[data-pane]')];
  const paneOf = (tab) => document.getElementById(tab.dataset.pane);
  const remembered = `kosh:tab:${panel.id}`;
  const show = (tab, animate = false) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-pressed', String(on));
      paneOf(t).classList.toggle('tab-off', !on);
      paneOf(t).classList.toggle('tab-on', on && animate);
    }
  };
  let preferred = null;
  try { preferred = localStorage.getItem(remembered); } catch { /* private mode */ }
  // Fund scan and Tax load after Holdings, so the remembered tab may only appear later.
  const sync = () => {
    tabs.forEach((t) => { t.hidden = paneOf(t).hidden; });
    bar.hidden = tabs.filter((t) => !t.hidden).length < 2;
    const current = tabs.find((t) => t.getAttribute('aria-pressed') === 'true');
    const wanted = tabs.find((t) => t.dataset.pane === preferred && !t.hidden);
    if (wanted) { if (wanted !== current) show(wanted); } else if (!current || current.hidden) show(tabs.find((t) => !t.hidden) ?? tabs[0]);
  };
  bar.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-pane]');
    if (!tab || tab.getAttribute('aria-pressed') === 'true') return;
    show(tab, true);
    preferred = tab.dataset.pane;
    try { localStorage.setItem(remembered, preferred); } catch { /* private mode */ }
  });
  // Watch only the panes, not the bar, so hiding a tab here doesn't call sync again.
  const observer = new MutationObserver(sync);
  tabs.forEach((t) => observer.observe(paneOf(t), { attributes: true, attributeFilter: ['hidden'] }));
  show(tabs[0]);
  sync();
}
document.querySelectorAll('.panel.tabbed').forEach(setupTabs);

$('.nav-links').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-target]');
  if (!button) return;
  document.querySelectorAll('.nav-links .nav-link').forEach((b) => b.classList.toggle('active', b === button));
  document.getElementById(button.dataset.target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// Pick up new SMS when you come back to the tab.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('#appView').hidden && Date.now() - lastLoaded > 60_000) load({ quiet: true });
});

load({ quiet: true });
