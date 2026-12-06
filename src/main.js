import './style.css';
import './command.css';
import './app.css';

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
  return `${new Date(iso).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short' })}, ${time}`;
}
const yearOf = (date) => date.toLocaleDateString('en-IN', { timeZone: IST, year: 'numeric' });
// "31 Dec", or "31 Dec 2025" when it isn't this year.
const shortDate = (iso) => {
  const date = new Date(iso);
  return date.toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', ...(yearOf(date) !== yearOf(new Date()) ? { year: 'numeric' } : {}) });
};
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

  renderSplit(data);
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
  const perCard = data.accounts.filter((a) => a.card && a.spentPaise).map((a) => `${a.bank.replace(' Card', '')} ${moneyRound(a.spentPaise)}`).join(', ');
  split.innerHTML = `<div class="split-bar"><span class="bank" data-pct="${(bankSpentPaise / spentPaise) * 100}"></span><span class="card" data-pct="${(cardSpentPaise / spentPaise) * 100}"></span></div>`
    + `<p><i class="bank"></i>Bank accounts <b>${esc(moneyRound(bankSpentPaise))}</b> <span>${pctOf(bankSpentPaise)}% of ${esc(moneyRound(spentPaise))}</span></p>`
    + `<p><i class="card"></i>Credit cards <b>${esc(moneyRound(cardSpentPaise))}</b> <span>${pctOf(cardSpentPaise)}%${perCard ? ` · ${esc(perCard)}` : ''}</span></p>`
    + (data.totals.cardBillsPaise ? `<p><span>Card bills paid from bank accounts: ${esc(moneyRound(data.totals.cardBillsPaise))}, not counted again</span></p>` : '');
  split.querySelectorAll('[data-pct]').forEach((bar) => { bar.style.width = `${bar.dataset.pct}%`; });
}

function renderMetrics(data) {
  const withBalance = data.accounts.filter((a) => a.balancePaise !== null);
  if (withBalance.length) {
    $('#balanceValue').textContent = moneyRound(withBalance.reduce((s, a) => s + a.balancePaise, 0));
    $('#balanceNote').textContent = withBalance.length === 1
      ? `${accountName(withBalance[0])} · ${balanceBasis(withBalance[0])}`
      : `${withBalance.length} accounts · SMS and bank statements`;
  } else {
    $('#balanceValue').textContent = '—';
    $('#balanceNote').textContent = 'Appears once an SMS includes “Avl bal” or a statement arrives';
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

// Where an account's balance comes from: "statement to 30 Nov + 3 SMS" or "SMS, 5 Dec 10:12".
function balanceBasis(a) {
  if (a.card) return `credit card · from ${a.fromStatements ? 'statement emails' : 'email alerts'}`;
  if (a.balancePaise === null) return 'no balance yet';
  const since = a.sinceBalance ? ` + ${a.sinceBalance} SMS since` : '';
  return a.balanceSource === 'statement' ? `statement to ${shortDate(a.balanceAt)}${since}` : `SMS balance, ${when(a.balanceAt)}${since}`;
}

// "Limit ₹2,50,000 · ₹2,10,000 available · ₹40,000 used (30 Nov)" / "Limit ₹1,00,000 · ₹4,200 spent since the 2 Nov bill payment"
function cardLimitLine(a, cards = []) {
  const c = cards.find((x) => x.issuer === a.bank);
  if (!c) return '';
  const all = c.cards.length > 1 ? ` (all ${c.cards.length} cards)` : '';
  const limit = c.limitPaise !== null ? `Limit ${moneyRound(c.limitPaise)}${all}${c.availablePaise !== null ? ` · ${moneyRound(c.availablePaise)} available` : ''}` : 'Limit not set (CARD_LIMITS)';
  const owed = c.owedPaise === null ? 'Owed unknown: no bill payment seen yet'
    : c.basis === 'alert' ? `Owed: from the ${shortDate(c.asOf)} alert, with later spends and payments netted`
    : c.basis === 'statement' ? `Owed: ${moneyRound(c.statement.totalDuePaise)} due on the ${c.statement.month ? `${c.statement.month} ` : ''}statement (${shortDate(c.statement.at)})${c.paidPaise ? ` − ${moneyRound(c.paidPaise)} paid` : ''} + spends since${c.statement.dueDate && c.statement.totalDuePaise > c.paidPaise ? ` · pay by ${shortDate(`${c.statement.dueDate}T12:00:00+05:30`)}` : ''}`
    : `Owed: card spends since ${shortDate(c.since)} − ${moneyRound(c.paidPaise)} paid${c.lastPaymentAt ? ` (last ${shortDate(c.lastPaymentAt)})` : ''}`;
  const unassigned = c === cards[0] && c.unassignedPaise ? `<small>${esc(moneyRound(c.unassignedPaise))} of card payments (e.g. CRED) couldn't be matched to a card</small>` : '';
  return `<small>${esc(limit)}</small><small>${esc(owed)}</small>${unassigned}`;
}

// A card's balance is what you owe on it (shared by all of that issuer's cards).
function cardOwed(a, cards = []) {
  const owed = cards.find((x) => x.issuer === a.bank)?.owedPaise;
  return owed == null ? '—' : `${owed > 0 ? '−' : ''}${money(owed)}`;
}

function renderAccounts(data) {
  $('#accountsList').innerHTML = data.accounts.length
    ? data.accounts.map((a) => `<div class="account-row"><span class="bank-icon ${esc(a.bank.toLowerCase())}">${esc(a.bank[0])}</span><span class="account-name"><b>${esc(accountName(a))}</b><small>${a.card ? `This month: spent ${esc(moneyRound(a.spentPaise))}` : `This month: −${esc(moneyRound(a.spentPaise))} · +${esc(moneyRound(a.receivedPaise))}`}</small><small>${esc(balanceBasis(a))}</small>${a.card ? cardLimitLine(a, data.cards) : ''}</span><strong>${a.card ? esc(cardOwed(a, data.cards)) : a.balancePaise !== null ? esc(money(a.balancePaise)) : '—'}</strong></div>`).join('')
    : empty('Accounts appear here after their first SMS alert or bank statement.');
}

function renderActivity(data) {
  $('#transactionsList').innerHTML = data.recent.length
    ? data.recent.map((t) => `<div class="transaction-row"><span class="transaction-icon">${t.kind === 'credit' ? '↙' : '↗'}</span><span><b>${esc(t.merchant)}</b><small>${esc(t.fromStatement ? `${shortDate(t.receivedAt)} · from statement` : when(t.receivedAt))} · ${esc(accountName(t))}${t.cardBill ? ' · card bill, not counted as spending' : ''}</small></span><strong class="${t.kind === 'credit' ? 'positive' : ''}">${t.kind === 'credit' ? '+' : '−'}${esc(money(t.amountPaise))}</strong></div>`).join('')
    : empty('No transactions yet. They appear here as bank SMS arrive.');
}

// --- Portfolio --------------------------------------------------------------------------------

const units = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 });
const price = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 4 });
const pct = (ratio) => `${(ratio * 100).toFixed(Math.abs(ratio) < 0.1 ? 2 : 1)}%`;
const signed = (paise) => `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${moneyRound(Math.abs(paise))}`;
const tone = (paise) => (paise > 0 ? 'positive' : paise < 0 ? 'warning' : '');
const dayLabel = (isoDate) => (isoDate ? new Date(`${isoDate}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—');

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
  $('#portfolioValue').textContent = moneyRound(totals.valuePaise);

  const trend = $('#portfolioTrend');
  if (totals.dayChangePaise === null) {
    trend.className = 'trend';
    trend.textContent = totals.asOf ? `Valued at prices as of ${dayLabel(totals.asOf)}` : '';
  } else {
    trend.className = `trend ${tone(totals.dayChangePaise)}`;
    trend.innerHTML = `${esc(signed(totals.dayChangePaise))} <span>on the latest trading day · prices as of ${esc(dayLabel(totals.asOf))}</span>`;
  }

  const stats = [['Invested', totals.investedPaise ? moneyRound(totals.investedPaise) : '—', '']];
  if (totals.gainPct !== null) stats.push(['Total gain', `${signed(totals.gainPaise)} · ${pct(totals.gainPct)}`, tone(totals.gainPaise)]);
  stats.push(['Holdings', String(p.holdings.length), '']);
  $('#portfolioStats').innerHTML = stats.map(([label, value, cls]) => `<div><span>${esc(label)}</span><strong class="${cls}">${esc(value)}</strong></div>`).join('');

  const total = p.categories.reduce((s, c) => s + c.valuePaise, 0) || 1;
  $('#allocationBar').innerHTML = p.categories.map((c, i) => `<span class="cat-${i % 4}" data-pct="${((c.valuePaise / total) * 100).toFixed(2)}" title="${esc(c.label)}"></span>`).join('');
  $('#allocationBar').querySelectorAll('[data-pct]').forEach((bar) => { bar.style.width = `${bar.dataset.pct}%`; });
  $('#allocationLegend').innerHTML = p.categories.map((c, i) => `<span><i class="cat-${i % 4}"></i>${esc(c.label)} <b>${esc(pct(c.valuePaise / total))}</b></span>`).join('');

  $('#holdingsList').innerHTML = p.holdings.map((h) => {
    const at = h.price === null ? 'no price yet' : `${h.kind === 'fund' ? 'NAV' : 'close'} ${price.format(h.price)} · ${dayLabel(h.priceDate)}${h.live ? '' : ' (statement)'}`;
    const gain = h.gainPaise === null
      ? (h.source === 'demat' && h.kind !== 'fund' ? '<small>add buy price for gain</small>' : '')
      : `<small class="${tone(h.gainPaise)}">${esc(signed(h.gainPaise))}${h.investedPaise ? ` · ${esc(pct(h.gainPaise / h.investedPaise))}` : ''}</small>`;
    const edited = h.edited ? ` · <button class="link-button" data-reset-holding="${esc(h.isin)}">edited, undo</button>` : '';
    const detail = [h.detail, qtyLabel(h), at].filter(Boolean).map(esc).join(' · ');
    const action = h.source === 'demat' ? editButton({ ...h, symbol: h.kind === 'fund' ? h.isin : h.detail }) : '';
    return `<div class="fund-row holding-row"><span class="holding-name"><b>${esc(h.name)}</b><small>${detail}${edited}</small></span><span class="holding-figures"><strong>${h.valuePaise === null ? '—' : esc(moneyRound(h.valuePaise))}</strong>${gain}</span>${action}</div>`;
  }).join('');

  const notes = [];
  for (const h of p.needsFix ?? []) notes.push(`<span class="warning">${esc(h.name)}: your emails show more sold than bought, so it's left out.</span> ${editButton({ ...h, units: 0 }, 'Set units')}`);
  if (p.funds) notes.push(`Non-demat funds from your CAS up to ${esc(dayLabel(p.funds.statementTo))}. <button class="link-button" data-action="remove-funds">Remove</button>`);
  if (totals.costCoverage < 1 && totals.gainPct !== null) notes.push('Gain counts only holdings with a known cost.');
  if (p.priceChecks.funds?.ok === false || p.priceChecks.stocks?.ok === false) notes.push('The latest price download failed; showing the last known prices.');
  $('#portfolioNote').innerHTML = notes.join('<br />');
  renderCasCheck(p.dematCas);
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
    ? `<span class="warning">${c.differences.length} difference${c.differences.length === 1 ? '' : 's'}</span>`
    : '<span class="positive">✓ matches your emails</span>';
  const facts = c.accounts.filter((a) => a.holdings).map((a) => `${dpName(a.dp)} (${a.depository}) ${moneyRound(a.valuePaise)}`);
  const parts = [];
  if (c.differences.length) {
    parts.push(`<h4>Units in your emails vs the CAS · the CAS is used</h4>${c.differences.map((d) => diffRow(d.isin.slice(0, 3) === 'INE' ? 'Share' : 'Fund', d.name, `emails ${units.format(d.emailUnits)} · CAS ${units.format(d.casUnits)}`)).join('')}`);
    parts.push(`<p class="muted">Emails often miss holdings bought before your email history starts. Transactions after ${esc(dayLabel(c.asOf))} still update these from your CDSL emails.</p>`);
  } else {
    parts.push('<p class="muted">Every holding in the CAS matches the units your CDSL emails add up to.</p>');
  }
  if (c.warnings.length) parts.push(`<p class="warning">Check this CAS: ${esc(c.warnings.join('; '))}.</p>`);
  box.innerHTML = `<details class="statement"${c.differences.length ? ' open' : ''}><summary><span class="bank-icon">C</span><span class="statement-title"><b>CDSL CAS · as on ${esc(new Date(`${c.asOf}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' }))}</b><small>${esc(facts.join(' · ') || 'No holdings')}</small></span>${status}</summary><div class="statement-body">${parts.join('')}</div></details>`;
}

async function loadPortfolio() {
  try {
    const response = await fetch('/api/portfolio', { headers: { Accept: 'application/json' } });
    if (response.status === 401) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    renderPortfolio(data);
  } catch {
    $('#portfolioValue').textContent = '—';
    $('#portfolioNote').textContent = "Couldn't load your portfolio. Try Refresh.";
  }
}

function clearPortfolio() {
  ['#portfolioStats', '#allocationBar', '#allocationLegend', '#holdingsList', '#portfolioNote', '#syncLine', '#casCheck'].forEach((s) => { $(s).innerHTML = ''; });
  ['#portfolioValue', '#portfolioTrend'].forEach((s) => { $(s).textContent = '—'; });
}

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
  const seen = new Set();
  $('#statementList').innerHTML = checks.map((c) => {
    const account = `${c.bank}:${c.accountHint}`;
    const latest = !seen.has(account);
    seen.add(account);
    const onlyHistory = !c.matched && !c.differences;
    const status = c.differences
      ? `<span class="warning">${c.differences} difference${c.differences === 1 ? '' : 's'}</span>`
      : onlyHistory ? '<span class="muted">before your SMS alerts</span>' : '<span class="positive">✓ matches your SMS</span>';
    const facts = [`${c.transactions} transactions`, `${c.matched} matched an SMS`];
    if (c.history && !onlyHistory) facts.push(`${c.history} before SMS began`);
    if (c.closingPaise !== null) facts.push(`closing ${money(c.closingPaise)}`);

    const parts = [];
    if (c.missing.length) parts.push(`<h4>On the statement, no SMS · added to your totals</h4>${c.missing.map((m) => diffRow(dayLabel(m.date), m.name || 'Unnamed transaction', `${sign(m.kind)}${money(m.amountPaise)}`, m.kind === 'credit' ? 'positive' : '')).join('')}`);
    if (c.extra.length) parts.push(`<h4>SMS not on the statement · left out of totals</h4>${c.extra.map((x) => diffRow(shortDate(x.receivedAt), x.merchant, `${sign(x.kind)}${money(x.amountPaise)}`, x.kind === 'credit' ? 'positive' : '')).join('')}`);
    if (c.balanceDiffs.length) parts.push(`<h4>Balance in the SMS differs from the statement</h4>${c.balanceDiffs.map((b) => diffRow(dayLabel(b.date), b.name, `SMS ${money(b.smsBalancePaise)} · statement ${money(b.statementBalancePaise)}`)).join('')}`);
    if (c.warnings.length) parts.push(`<p class="warning">Check this statement: ${esc(c.warnings.join('; '))}.</p>`);
    if (!parts.length) parts.push(`<p class="muted">${onlyHistory ? `Imported as history: your SMS for this account start ${c.smsSince ? esc(shortDate(isoDay(c.smsSince))) : 'later'}.` : 'Every transaction on the statement has a matching SMS, and nothing extra.'}</p>`);

    return `<details class="statement"${latest && c.differences ? ' open' : ''}><summary><span class="bank-icon ${esc(c.bank.toLowerCase())}">${esc(c.bank[0])}</span><span class="statement-title"><b>${esc(accountName(c))} · ${esc(periodLabel(c))}</b><small>${esc(facts.join(' · '))}</small></span>${status}</summary><div class="statement-body">${parts.join('')}</div></details>`;
  }).join('');
}

function render(data) {
  renderHero(data);
  renderMetrics(data);
  renderChart(data);
  renderMerchants(data);
  renderAccounts(data);
  renderActivity(data);
  renderStatements(data);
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
    await loadPortfolio();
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
  ['#accountsList', '#transactionsList', '#merchantList', '#spendChart', '#statementList'].forEach((s) => { $(s).innerHTML = ''; });
  ['#heroSpent', '#heroReceived', '#heroCount', '#balanceValue', '#todayValue', '#biggestValue'].forEach((s) => { $(s).textContent = '—'; });
  clearPortfolio();
  showLogin();
}));

// --- Portfolio dialogs ------------------------------------------------------------------------

document.querySelectorAll('[data-open]').forEach((button) => button.addEventListener('click', () => {
  const dialog = document.getElementById(button.dataset.open);
  dialog.querySelector('form').reset();
  dialog.querySelector('.login-error').textContent = '';
  dialog.showModal();
}));
document.querySelectorAll('dialog [data-close]').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));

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
