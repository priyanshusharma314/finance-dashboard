import { CATEGORIES } from './categories.js';

// The daily email, in Kosh's Midnight look. Email clients ignore most CSS, so it is tables with
// inline styles; Satoshi loads where the client allows web fonts (Apple Mail) and falls back to
// the system font elsewhere (Gmail). Every section appears only when it has something to say.

const C = { bg: '#0b0f1e', panel: '#141a2e', panel2: '#1a2138', line: '#20283f', text: '#e8ebf4', muted: '#a3abc3', faint: '#737d9c', gold: '#d6b77a', green: '#63c99d', red: '#f08b6d', blue: '#7d97ea' };
const FONT = "'Satoshi', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise) => rupee.format(Math.round(paise / 100));
const signed = (paise) => `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${money(Math.abs(paise))}`;
const colour = (paise) => (paise > 0 ? C.green : paise < 0 ? C.red : C.text);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (ymd, opts = { day: 'numeric', month: 'short' }) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', ...opts });
const istToday = (now) => new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);

// ---------- Building blocks

const eyebrow = (text, color = C.faint) => `<div style="font:500 11px/1.4 ${FONT};letter-spacing:.12em;text-transform:uppercase;color:${color}">${esc(text)}</div>`;
const figure = (text, size = 40, color = C.text) => `<div style="font:500 ${size}px/1.1 ${FONT};letter-spacing:-.03em;color:${color};margin-top:8px">${text}</div>`;
const fine = (html) => `<div style="font:400 12px/1.55 ${FONT};color:${C.faint};margin-top:12px">${html}</div>`;
const panel = (inner, { border = C.line, pad = 24 } = {}) => `<tr><td style="padding:0 0 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.panel};border:1px solid ${border};border-radius:20px"><tr><td style="padding:${pad}px">${inner}</td></tr></table></td></tr>`;
// One line of a list: left text (with an optional second line) and a right-aligned figure.
const row = ({ left, sub = '', right = '', rightColor = C.text, first = false, chip = '' }) => `<tr>
  ${chip ? `<td width="46" valign="middle" style="padding:10px 12px 10px 0;${first ? '' : `border-top:1px solid ${C.line};`}">${chip}</td>` : ''}
  <td valign="middle" style="padding:10px 0;${first ? '' : `border-top:1px solid ${C.line};`}font:500 14px/1.4 ${FONT};color:${C.text}">${left}${sub ? `<div style="font:400 12px/1.4 ${FONT};color:${C.faint};margin-top:2px">${sub}</div>` : ''}</td>
  <td align="right" valign="middle" style="padding:10px 0 10px 12px;${first ? '' : `border-top:1px solid ${C.line};`}font:500 14px/1.4 ${FONT};color:${rightColor};white-space:nowrap">${right}</td></tr>`;
const list = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px">${rows.map((r, i) => row({ ...r, first: i === 0 })).join('')}</table>`;
const dateChip = (ymd) => `<table role="presentation" cellpadding="0" cellspacing="0" style="background:${C.panel2};border:1px solid ${C.line};border-radius:10px"><tr><td align="center" style="width:42px;padding:5px 0;font:500 15px/1.1 ${FONT};color:${C.text}">${esc(day(ymd, { day: 'numeric' }))}<div style="font:500 9.5px/1.2 ${FONT};letter-spacing:.08em;text-transform:uppercase;color:${C.faint}">${esc(day(ymd, { month: 'short' }))}</div></td></tr></table>`;
// A thin progress bar (pct 0-100) in a colour.
const bar = (pct, color) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:6px"><tr><td style="background:${C.line};border-radius:3px;height:4px;line-height:4px;font-size:0"><div style="width:${Math.max(2, Math.min(100, pct)).toFixed(1)}%;background:${color};height:4px;border-radius:3px;font-size:0;line-height:4px">&nbsp;</div></td></tr></table>`;

// ---------- Sections

function spentHero(summary) {
  const t = summary.totals;
  const diff = t.spentPaise - (t.lastMonthToDatePaise ?? 0);
  const vs = t.lastMonthToDatePaise
    ? `<span style="color:${diff > 0 ? C.red : C.green}">${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'}</span> than by this day last month`
    : 'First month on record';
  // Daily spending this month as small bars, like the dashboard's chart.
  const days = summary.daily ?? [];
  const top = Math.max(...days.map((d) => d.spentPaise), 1);
  const bars = days.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px"><tr>${days.map((d) => {
    const h = d.future ? 2 : Math.max(2, Math.round((d.spentPaise / top) * 44));
    return `<td valign="bottom" style="height:46px;padding:0 1px"><div style="height:${h}px;line-height:${h}px;font-size:0;border-radius:2px;background:${d.future ? C.line : d.spentPaise ? C.gold : C.line}">&nbsp;</div></td>`;
  }).join('')}</tr></table>` : '';
  const today = days.filter((d) => !d.future).at(-1) ?? null;
  const yesterday = today ? days.find((d) => d.day === today.day - 1) ?? null : null;
  const split = t.cardSpentPaise ? `Bank ${money(t.bankSpentPaise)} · Cards ${money(t.cardSpentPaise)} · ` : '';
  return panel(`${eyebrow(`Spent in ${summary.monthLabel}`)}${figure(esc(money(t.spentPaise)), 44)}
    <div style="font:400 13px/1.5 ${FONT};color:${C.muted};margin-top:8px">${vs}${yesterday ? ` · ${money(yesterday.spentPaise)} yesterday` : ''}</div>
    ${bars}${fine(`${split}${t.count} transactions this month`)}`);
}

function tiles(summary, worth) {
  const banks = (summary.accounts ?? []).filter((a) => !a.card && a.bank !== 'Cash' && Number.isFinite(a.balancePaise));
  const items = [];
  if (banks.length) items.push(['Bank', money(banks.reduce((s, a) => s + a.balancePaise, 0)), C.text]);
  items.push(['Received', money(summary.totals.receivedPaise), C.green]);
  if (worth) items.push(['Net worth', money(worth.totalPaise), C.gold]);
  const cell = ([k, v, color], i) => `<td width="${Math.floor(100 / items.length)}%" valign="top" style="padding:0 ${i < items.length - 1 ? 7 : 0}px 0 ${i ? 7 : 0}px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.panel};border:1px solid ${C.line};border-radius:16px"><tr><td style="padding:14px">${eyebrow(k)}<div style="font:500 18px/1.2 ${FONT};letter-spacing:-.02em;color:${color};margin-top:8px;white-space:nowrap">${esc(v)}</div></td></tr></table></td>`;
  return `<tr><td style="padding:0 0 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${items.map(cell).join('')}</tr></table></td></tr>`;
}

function dueSoon(upcoming, now) {
  const today = istToday(now);
  const limit = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 864e5).toISOString().slice(0, 10);
  const items = (upcoming?.items ?? []).filter((i) => i.date <= limit);
  if (!items.length) return '';
  const out = items.filter((i) => i.direction === 'out').reduce((s, i) => s + i.amountPaise, 0);
  return panel(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td>${eyebrow('Due in the next 7 days')}</td><td align="right" style="font:500 13px ${FONT};color:${C.muted}">${out ? `${esc(money(out))} going out` : ''}</td></tr></table>
    ${list(items.map((i) => ({
      chip: dateChip(i.date),
      left: `${esc(i.kind)} · ${esc(i.merchant)}`,
      sub: `${esc(i.basis)}${i.late ? ` · <span style="color:${C.red}">not seen yet</span>` : i.confidence === 'learning' ? ' · learning' : ''}`,
      right: `${i.direction === 'in' ? '+' : ''}${i.approx ? '~' : ''}${esc(money(i.amountPaise))}`,
      rightColor: i.direction === 'in' ? C.green : C.text
    })))}`);
}

function budgetWarnings(budgets = []) {
  const warn = budgets.filter((b) => b.status !== 'ok');
  if (!warn.length) return '';
  return panel(`${eyebrow('Budgets to watch', C.gold)}${warn.map((b) => {
    const color = b.status === 'over' ? C.red : C.gold;
    const note = b.status === 'over' ? `Over by ${money(b.spentPaise - b.budgetPaise)}` : `Faster than usual · ${money(Math.max(0, b.budgetPaise - b.spentPaise))} left`;
    return `<div style="margin-top:14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="font:500 14px ${FONT};color:${C.text}">${esc(LABEL.get(b.id) ?? 'Other')}</td><td align="right" style="font:500 14px ${FONT};color:${C.text}">${esc(money(b.spentPaise))} <span style="color:${C.faint}">of ${esc(money(b.budgetPaise))}</span></td></tr></table>${bar((b.spentPaise / b.budgetPaise) * 100, color)}<div style="font:400 12px ${FONT};color:${color};margin-top:6px">${esc(note)}</div></div>`;
  }).join('')}`, { border: '#3a3423' });
}

const CADENCE = { monthly: 'monthly', quarterly: 'quarterly', yearly: 'yearly' };
const when = (iso) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
function alertLine(a) {
  const where = `${a.tx.bank}${a.tx.accountHint ? ` ••${a.tx.accountHint}` : ''}`;
  const b = (t) => `<b style="font-weight:500;color:${C.text}">${esc(t)}</b>`;
  if (a.type === 'new') return `New ${CADENCE[a.cadence]} charge: ${b(a.tx.merchant)} ${money(a.tx.amountPaise)} on ${esc(where)}, first on ${esc(when(a.firstAt))}`;
  if (a.type === 'price') return `${b(a.tx.merchant)} went up from ${money(a.fromPaise)} to ${money(a.toPaise)} (+${Math.round((a.toPaise / a.fromPaise - 1) * 100)}%)`;
  if (a.type === 'duplicate') return `Charged twice? ${b(a.tx.merchant)} ${money(a.tx.amountPaise)} on ${esc(where)}, twice within minutes`;
  return `Bigger than usual: ${b(a.tx.merchant)} ${money(a.tx.amountPaise)}, usually about ${money(a.usualPaise)}`;
}
function alerts(watch, now) {
  const fresh = (watch?.alerts ?? []).filter((a) => now.getTime() - Date.parse(a.at) <= 24 * 3600e3);
  if (!fresh.length) return '';
  return panel(`${eyebrow('Worth a look', C.red)}${fresh.map((a) => `<div style="font:400 14px/1.5 ${FONT};color:${C.muted};margin-top:12px">${alertLine(a)}</div>`).join('')}${fine('Hide any of these on the dashboard.')}`, { border: '#4a2c28' });
}

// International funds that opened or closed since the last email (lib/intl.js).
const INTL_VERB = { opened: ['Opened', C.gold], changed: ['Changed', C.gold], closed: ['Closed', C.muted] };
function intlNews(news = []) {
  if (!news.length) return '';
  return panel(`${eyebrow('International funds', C.gold)}${list(news.slice(0, 8).map((f) => {
    const [verb, color] = INTL_VERB[f.change] ?? INTL_VERB.changed;
    return { left: `${f.watched ? `<span style="color:${C.gold}">★</span> ` : ''}${esc(f.name)}`, sub: esc(f.status.charAt(0).toUpperCase() + f.status.slice(1)), right: esc(verb), rightColor: color };
  }))}${news.length > 8 ? fine(`and ${news.length - 8} more on the dashboard`) : ''}${fine('From Kuvera’s public fund data. Confirm in your app before investing.')}`, { border: '#3a3423' });
}

function portfolio(p) {
  if (!p?.hasHoldings) return '';
  const t = p.totals;
  const lines = [];
  if (t.dayChangePaise !== null) lines.push(`<span style="color:${colour(t.dayChangePaise)}">${signed(t.dayChangePaise)}</span> on the latest trading day`);
  if (t.gainPct !== null) lines.push(`<span style="color:${colour(t.gainPaise)}">${signed(t.gainPaise)} (${(t.gainPct * 100).toFixed(1)}%)</span> overall`);
  const movers = p.holdings.filter((h) => h.dayChangePaise).sort((a, b) => Math.abs(b.dayChangePaise) - Math.abs(a.dayChangePaise)).slice(0, 3);
  return panel(`${eyebrow('Portfolio')}${figure(esc(money(t.valuePaise)), 32)}<div style="font:400 13px/1.5 ${FONT};color:${C.muted};margin-top:8px">${lines.join(' · ') || 'Day change appears after the next price update.'}</div>
    ${movers.length ? list(movers.map((h) => ({ left: esc(h.kind === 'stock' ? h.detail : h.name), right: esc(signed(h.dayChangePaise)), rightColor: colour(h.dayChangePaise) }))) : ''}`);
}

function recap(r) {
  if (!r) return '';
  const change = (now, before) => (before ? `${now >= before ? '+' : '−'}${Math.round(Math.abs(now / before - 1) * 100)}%` : 'new');
  const moved = [...r.rows].sort((a, b) => Math.abs(b.paise - b.prevPaise) - Math.abs(a.paise - a.prevPaise)).slice(0, 4);
  return panel(`${eyebrow(`${r.label} · recap`, C.gold)}${figure(`Spent ${esc(money(r.totalPaise))}`, 28)}
    <div style="font:400 13px/1.5 ${FONT};color:${C.muted};margin-top:6px">${r.prevPaise ? `${change(r.totalPaise, r.prevPaise)} on the month before (${money(r.prevPaise)})` : 'First full month on record'}</div>
    ${r.text ? `<div style="font:400 14px/1.6 ${FONT};color:${C.text};margin-top:14px;padding:14px 16px;background:${C.panel2};border-radius:14px"><span style="color:${C.gold}">✦</span> ${esc(r.text)}</div>` : ''}
    ${moved.length ? list(moved.map((c) => ({ left: esc(c.label), sub: `${money(c.prevPaise)} the month before`, right: `${esc(money(c.paise))} <span style="color:${C.faint}">${esc(change(c.paise, c.prevPaise))}</span>` }))) : ''}`);
}

function review(r) {
  if (!r) return '';
  const stats = [['Money in', money(r.inPaise)], ['Spent', money(r.spentPaise)], ['Invested', money(r.investedPaise)]];
  return panel(`${eyebrow(`FY ${r.fy} · year in review`, C.gold)}${figure(`Saved <span style="color:${colour(r.savedPaise)}">${esc(money(r.savedPaise))}</span>`, 30)}
    <div style="font:400 13px/1.5 ${FONT};color:${C.muted};margin-top:6px">${r.ratePct !== null ? `${r.ratePct}% of what came in` : ''}${r.partialFrom ? ` · from ${esc(day(r.partialFrom, { day: 'numeric', month: 'short', year: 'numeric' }))}` : ''}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px"><tr>${stats.map(([k, v]) => `<td valign="top">${eyebrow(k)}<div style="font:500 16px ${FONT};color:${C.text};margin-top:4px">${esc(v)}</div></td>`).join('')}</tr></table>
    ${r.text ? `<div style="font:400 14px/1.6 ${FONT};color:${C.text};margin-top:14px;padding:14px 16px;background:${C.panel2};border-radius:14px"><span style="color:${C.gold}">✦</span> ${esc(r.text)}</div>` : ''}
    ${r.categories.length ? list(r.categories.slice(0, 4).map((c) => ({ left: esc(c.label), right: `${esc(money(c.paise))} <span style="color:${C.faint}">${c.pct}%</span>` }))) : ''}
    ${fine('The full review is on the dashboard, under Savings.')}`);
}

function statementCheck(checks = []) {
  const latest = new Map();
  for (const c of checks) if (!latest.has(`${c.bank}:${c.accountHint}`)) latest.set(`${c.bank}:${c.accountHint}`, c);
  const lines = [...latest.values()].filter((c) => c.differences).map((c) => {
    const parts = [];
    if (c.missing.length) parts.push(`${c.missing.length} on the statement with no SMS`);
    if (c.extra.length) parts.push(`${c.extra.length} SMS not on the statement`);
    if (c.balanceDiffs.length) parts.push(`${c.balanceDiffs.length} balance mismatch${c.balanceDiffs.length === 1 ? '' : 'es'}`);
    return { left: `${esc(c.bank)} ••${esc(c.accountHint)}`, sub: `Statement to ${esc(c.periodTo)}: ${esc(parts.join(', '))}` };
  });
  return lines.length ? panel(`${eyebrow('SMS vs bank statements')}${list(lines)}${fine('Details on the dashboard.')}`) : '';
}

// ---------- The email

export function renderEmail({ summary, portfolio: p = null, worth = null, recap: r = null, review: yr = null, intl = [], origin = '', now = new Date() }) {
  const date = now.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' });
  const font = origin ? `<style>@font-face{font-family:'Satoshi';font-weight:500;src:url('${origin}/fonts/satoshi-500.woff2') format('woff2')}@font-face{font-family:'Satoshi';font-weight:400;src:url('${origin}/fonts/satoshi-400.woff2') format('woff2')}</style>` : '';
  const body = [
    spentHero(summary),
    tiles(summary, worth),
    dueSoon(summary.upcoming, now),
    budgetWarnings(summary.budgets),
    alerts(summary.watch, now),
    intlNews(intl),
    yr ? review(yr) : '',
    recap(r),
    portfolio(p),
    statementCheck(summary.statements)
  ].join('');
  const button = origin ? `<tr><td align="center" style="padding:10px 0 6px"><a href="${esc(origin)}" style="display:inline-block;background:${C.gold};color:#17120a;font:500 14px ${FONT};text-decoration:none;padding:13px 28px;border-radius:999px">Open Kosh</a></td></tr>` : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">${font}<title>Kosh</title></head>
<body style="margin:0;padding:0;background:${C.bg}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg}"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
<tr><td style="padding:0 4px 22px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
  <td valign="middle" width="44"><div style="width:34px;height:34px;line-height:34px;text-align:center;border-radius:11px;background:${C.gold};color:#17120a;font:500 18px/34px ${FONT}">₹</div></td>
  <td valign="middle" style="font:500 22px/1 ${FONT};letter-spacing:-.03em;color:${C.text}">Kosh</td>
  <td valign="middle" align="right" style="font:400 13px ${FONT};color:${C.faint}">${esc(date)}</td>
</tr></table></td></tr>
${body}
${button}
<tr><td style="padding:16px 4px 0;font:400 11.5px/1.6 ${FONT};color:${C.faint};text-align:center">Figures come from bank SMS; months covered by a bank statement use the statement. Portfolio values use the latest AMFI NAVs and exchange closing prices.</td></tr>
</table></td></tr></table></body></html>`;
}

export function emailSubject(summary, portfolio = null) {
  return `Kosh · spent ${money(summary.totals.spentPaise)} this month${portfolio?.hasHoldings ? ` · portfolio ${money(portfolio.totals.valuePaise)}` : ''}`;
}
