import './style.css';
import './command.css';
import './app.css';

const $ = (selector) => document.querySelector(selector);
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const rupeeRound = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise) => rupee.format(paise / 100);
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
  return `${new Date(iso).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short' })}, ${time}`;
}
const shortDate = (iso) => new Date(iso).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short' });
const accountName = (a) => `${a.bank}${a.accountHint ? ` ••${a.accountHint}` : ''}`;
const empty = (text) => `<p class="empty">${esc(text)}</p>`;

let lastLoaded = 0;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3200);
}

function showLogin() {
  $('#appView').hidden = true;
  $('#loginView').hidden = false;
  $('#password').value = '';
  $('#password').focus();
}

function showApp() {
  $('#loginView').hidden = true;
  $('#appView').hidden = false;
}

function renderHero(data) {
  const { totals } = data;
  $('#monthLabel').textContent = data.monthLabel.toUpperCase();
  $('#heroSpent').textContent = moneyRound(totals.spentPaise);
  $('#heroReceived').textContent = moneyRound(totals.receivedPaise);
  $('#heroCount').textContent = String(totals.count);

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

function renderMetrics(data) {
  const withBalance = data.accounts.filter((a) => a.balancePaise !== null);
  if (withBalance.length) {
    $('#balanceValue').textContent = moneyRound(withBalance.reduce((s, a) => s + a.balancePaise, 0));
    $('#balanceNote').textContent = withBalance.length === 1
      ? `${accountName(withBalance[0])} · as of ${shortDate(withBalance[0].balanceAt)}`
      : `${withBalance.length} accounts · latest SMS per account`;
  } else {
    $('#balanceValue').textContent = '—';
    $('#balanceNote').textContent = 'Appears once an SMS includes “Avl bal”';
  }

  $('#todayValue').textContent = moneyRound(data.totals.spentTodayPaise);
  $('#todayNote').textContent = new Date().toLocaleDateString('en-IN', { timeZone: IST, weekday: 'long', day: 'numeric', month: 'short' });

  if (data.biggest) {
    $('#biggestValue').textContent = moneyRound(data.biggest.amountPaise);
    $('#biggestNote').textContent = `${data.biggest.merchant} · ${shortDate(data.biggest.receivedAt)}`;
  } else {
    $('#biggestValue').textContent = '—';
    $('#biggestNote').textContent = 'No spending this month yet';
  }
}

function renderChart(data) {
  $('#chartTitle').textContent = data.monthLabel;
  // Square-root scale: one big SIP/rent day would otherwise flatten every normal day to nothing.
  const max = Math.sqrt(Math.max(...data.daily.map((d) => d.spentPaise), 1));
  const todayIndex = data.daily.findIndex((d) => d.future) - 1;
  const chart = $('#spendChart');
  chart.innerHTML = data.daily.map((d, i) => {
    const label = d.day === 1 || d.day % 5 === 0 ? `<small>${d.day}</small>` : '<small>&nbsp;</small>';
    const cls = ['bar', d.future ? 'future' : '', i === todayIndex || (todayIndex < 0 && i === data.daily.length - 1) ? 'current' : ''].join(' ');
    return `<div class="bar-wrap" title="${esc(`${d.day}: ${moneyRound(d.spentPaise)}`)}"><span class="${cls}" data-pct="${d.spentPaise ? Math.max(3, Math.round((Math.sqrt(d.spentPaise) / max) * 100)) : 1}"></span>${label}</div>`;
  }).join('');
  // Heights set through the DOM (not inline style attributes) so the page CSP can forbid inline styles.
  chart.querySelectorAll('[data-pct]').forEach((bar) => { bar.style.height = `${bar.dataset.pct}%`; });
}

function renderMerchants(data) {
  $('#merchantList').innerHTML = data.topMerchants.length
    ? data.topMerchants.map((m) => `<div><span>${esc(m.merchant)} <small class="muted">× ${m.count}</small></span><b>${esc(moneyRound(m.spentPaise))}</b></div>`).join('')
    : empty('No spending recorded this month yet.');
}

function renderAccounts(data) {
  $('#accountsList').innerHTML = data.accounts.length
    ? data.accounts.map((a) => `<div class="account-row"><span class="bank-icon ${esc(a.bank.toLowerCase())}">${esc(a.bank[0])}</span><span class="account-name"><b>${esc(accountName(a))}</b><small>This month: −${esc(moneyRound(a.spentPaise))} · +${esc(moneyRound(a.receivedPaise))}</small></span><strong title="${a.balanceAt ? esc(`Balance as of ${when(a.balanceAt)}`) : 'No balance in SMS yet'}">${a.balancePaise !== null ? esc(money(a.balancePaise)) : '—'}</strong></div>`).join('')
    : empty('Accounts appear here after their first SMS alert.');
}

function renderActivity(data) {
  $('#transactionsList').innerHTML = data.recent.length
    ? data.recent.map((t) => `<div class="transaction-row"><span class="transaction-icon">${t.kind === 'credit' ? '↙' : '↗'}</span><span><b>${esc(t.merchant)}</b><small>${esc(when(t.receivedAt))} · ${esc(accountName(t))}</small></span><strong class="${t.kind === 'credit' ? 'positive' : ''}">${t.kind === 'credit' ? '+' : '−'}${esc(money(t.amountPaise))}</strong></div>`).join('')
    : empty('No transactions yet. They appear here as bank SMS arrive.');
}

function render(data) {
  renderHero(data);
  renderMetrics(data);
  renderChart(data);
  renderMerchants(data);
  renderAccounts(data);
  renderActivity(data);
  $('#updatedAt').textContent = `Updated ${new Date(data.generatedAt).toLocaleTimeString('en-IN', { timeZone: IST, hour: 'numeric', minute: '2-digit' })}`;
}

async function load({ quiet = false } = {}) {
  try {
    const response = await fetch('/api/dashboard', { headers: { Accept: 'application/json' } });
    if (response.status === 401) return showLogin();
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load your data.');
    showApp();
    render(data);
    lastLoaded = Date.now();
    if (!quiet) toast('Up to date');
  } catch (error) {
    showApp();
    toast(error.message || 'Could not load your data.');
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
  ['#accountsList', '#transactionsList', '#merchantList', '#spendChart'].forEach((s) => { $(s).innerHTML = ''; });
  ['#heroSpent', '#heroReceived', '#heroCount', '#balanceValue', '#todayValue', '#biggestValue'].forEach((s) => { $(s).textContent = '—'; });
  showLogin();
}));

$('#refreshBtn').addEventListener('click', () => load());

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
