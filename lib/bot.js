import { ask } from './ask.js';
import { loadIntl, statusText } from './intl.js';
import { CATEGORIES } from './categories.js';
import { netWorthOf } from './networth.js';
import { currentPortfolio } from './portfolio.js';
import { loadSummary } from './statements.js';

// Questions sent to the Kosh WhatsApp bot (api/ingest/statement.py forwards them as { ask_text }).
// Common ones (net worth, balance, spent, due, budgets, savings, loans, PPF/EPF, portfolio) are
// answered here from the dashboard's own figures, with no AI. Anything else goes to Ask Kosh
// (lib/ask.js), which sends Gemini only the question. Replies are WhatsApp text: *bold*, • lists.

const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const MAX_REPLY = 4000;
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise) => rupee.format(Math.round(paise / 100));
const signed = (paise) => `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${money(Math.abs(paise))}`;
const day = (ymd) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const HELP_TEXT = [
  '*Ask me about your money*, for example:',
  '• net worth', '• balance', '• spent today / spent this month', '• what’s due', '• budgets', '• savings rate',
  '• loan', '• PPF / EPF', '• portfolio', '• international funds',
  '• or anything like “food last month” or “biggest payments this week”',
  '',
  'Forward EPFO passbook PDFs, the EPFO “Your EPF Balance” message, ICICI/HDFC statements or CDSL CAS PDFs and I’ll update Kosh.'
].join('\n');

const bankLines = (s) => (s.accounts ?? []).filter((a) => !a.card && Number.isFinite(a.balancePaise)).map((a) => `• ${a.bank} ••${a.accountHint}: ${money(a.balancePaise)}`);

// Each quick answer: a test on the lower-cased question and what to reply from the summary.
const QUICK = [
  {
    test: /^(?:hi|hello|hey|help|menu|start|\?)\b/,
    reply: () => HELP_TEXT
  },
  {
    test: /net\s*worth|what am i worth/,
    reply: async (s) => {
      const portfolio = await currentPortfolio().catch(() => null);
      const w = netWorthOf(s, portfolio?.hasHoldings ? portfolio.totals.valuePaise : null);
      const parts = [['Bank', w.assets.bank], ['Investments', w.assets.investments], ['EPF', w.assets.epf], ['PPF', w.assets.ppf]].filter(([, p]) => p);
      const owed = [['Cards', w.owed.cards], ['Loans', w.owed.loans]].filter(([, p]) => p);
      const last = (s.netWorthHistory ?? []).at(-31);
      return [
        `*Net worth ${money(w.totalPaise)}*`,
        ...parts.map(([k, p]) => `• ${k}: ${money(p)}`),
        ...owed.map(([k, p]) => `• ${k} owed: −${money(p)}`),
        last ? `${signed(w.totalPaise - last.totalPaise)} since ${day(last.date)}` : null,
        w.missing.length ? `Not counted yet: ${w.missing.join(', ')}` : null
      ].filter(Boolean).join('\n');
    }
  },
  {
    test: /\b(?:bank )?balances?\b|money in (?:the|my) bank/,
    reply: (s) => {
      const lines = bankLines(s);
      if (!lines.length) return 'Kosh hasn’t seen a bank balance yet. It reads them from bank SMS.';
      const total = (s.accounts ?? []).filter((a) => !a.card && Number.isFinite(a.balancePaise)).reduce((t, a) => t + a.balancePaise, 0);
      return [`*In the bank: ${money(total)}*`, ...lines].join('\n');
    }
  },
  {
    test: /^(?:how much (?:have i |did i )?)?(?:spent|spend|spending)(?: so far)?(?: (?:today|this month|month))?\s*\??$/,
    reply: (s, q) => {
      const t = s.totals;
      if (/today/.test(q)) return `*Spent today: ${money(t.spentTodayPaise)}*\nThis month so far: ${money(t.spentPaise)}`;
      const diff = t.spentPaise - t.lastMonthToDatePaise;
      const vs = t.lastMonthToDatePaise ? `\n${money(Math.abs(diff))} ${diff >= 0 ? 'more' : 'less'} than by this day last month (${money(t.lastMonthToDatePaise)})` : '';
      const top = (s.categories?.spending ?? []).slice(0, 4).map((c) => `• ${LABEL.get(c.id) ?? 'Other'}: ${money(c.spentPaise)}`);
      return [`*Spent in ${s.monthLabel}: ${money(t.spentPaise)}*${vs}`, ...top, t.spentTodayPaise ? `Today: ${money(t.spentTodayPaise)}` : null].filter(Boolean).join('\n');
    }
  },
  {
    test: /\bdue\b|coming up|upcoming|next (?:emi|sip|bill|payment)s?|bills?\s*\??$/,
    reply: (s) => {
      const u = s.upcoming;
      const items = (u?.items ?? []).filter((i) => i.direction === 'out').slice(0, 10);
      if (!items.length) return 'Nothing Kosh knows of is due in the next 30 days. It learns SIPs, EMIs and bills after seeing them two months running.';
      return [`*Due in the next 30 days: ${money(u.next30OutPaise)}*`, ...items.map((i) => `• ${day(i.date)} · ${i.kind} · ${i.merchant}: ${i.approx ? '~' : ''}${money(i.amountPaise)}${i.late ? ' (not seen yet)' : i.confidence === 'learning' ? ' (learning)' : ''}`),
        u.salary ? `Salary expected ${day(u.salary.date)}.` : null].filter(Boolean).join('\n');
    }
  },
  {
    test: /budget/,
    reply: (s) => {
      const list = s.budgets ?? [];
      if (!list.length) return 'No budgets yet: Kosh suggests them after a full month of spending.';
      const word = { over: 'over', fast: 'running fast', ok: 'on track' };
      return [`*Budgets, ${s.monthLabel}*`, ...list.slice(0, 10).map((b) => `• ${LABEL.get(b.id) ?? 'Other'}: ${money(b.spentPaise)} of ${money(b.budgetPaise)} (${word[b.status]})`)].join('\n');
    }
  },
  {
    test: /sav(?:ing|ings|ed)\b|savings rate/,
    reply: (s) => {
      const months = s.cashflow ?? [];
      const now = months.at(-1);
      const last = months.filter((m) => !m.current && m.inPaise > 0).at(-1);
      const line = (m, label) => `${label}: ${m.ratePct === null ? '—' : `${m.ratePct}%`} (in ${money(m.inPaise)}, spent ${money(m.spentPaise)}, saved ${signed(m.savedPaise)})`;
      return [
        '*Savings rate*',
        last ? `• ${line(last, last.label)}` : null,
        now ? `• ${line(now, 'This month so far')}` : null,
        s.emergency ? `Emergency fund covers ${s.emergency.months} months of spending.` : null
      ].filter(Boolean).join('\n');
    }
  },
  {
    test: /\bloans?\b|outstanding|emis? left/,
    reply: (s) => {
      const loans = (s.loans ?? []).filter((l) => !l.closed);
      if (!loans.length) return 'No loans set up in Kosh. Add one on the dashboard.';
      return loans.map((l) => [`*${l.lender} loan: ${money(l.outstandingPaise)} left*`, l.nextEmiOn ? `• Next EMI ${money(l.emiPaise)} on ${day(l.nextEmiOn)}` : null,
        l.emisLeft ? `• ${plural(l.emisLeft, 'EMI')} to go, last on ${day(l.lastEmiOn)}` : null].filter(Boolean).join('\n')).join('\n\n');
    }
  },
  {
    test: /\bppf\b/,
    reply: (s) => (s.ppf
      ? `*PPF ${money(s.ppf.balancePaise)}*\n• Deposited in FY ${s.ppf.fy}: ${money(s.ppf.depositedThisFyPaise)}\n• ${s.ppf.roomLeftPaise ? `${money(s.ppf.roomLeftPaise)} more can go in this year` : 'This year’s ₹1.5 lakh is in'}${s.ppf.accruedPaise ? `\n• Interest building up: ${money(s.ppf.accruedPaise)} (credited 31 March)` : ''}`
      : 'PPF isn’t set up in Kosh yet.')
  },
  {
    test: /\bepf\b|\bpf\b|provident/,
    reply: (s) => (s.epf?.accounts?.length
      ? `*EPF ${money(s.epf.totalPaise)}*\n• Yours: ${money(s.epf.employeePaise)} · Employer: ${money(s.epf.employerPaise)}${s.epf.checkedAt ? `\nAs of ${day(new Date(Date.parse(s.epf.checkedAt) + 5.5 * 3600e3).toISOString().slice(0, 10))}` : ''}`
      : 'No EPF balance yet. Forward me the EPFO bot’s “Your EPF Balance” message.')
  },
  {
    // Before "portfolio", which also answers to "mutual funds".
    test: /international|overseas|foreign funds?|funds? (?:are |is )?open|open funds?|watchlist/,
    reply: async () => {
      const d = await loadIntl().catch(() => null);
      if (!d?.hasData) return 'Kosh couldn’t check which international funds are open just now. Try again in a while.';
      const line = (f) => `• ${f.name}: ${statusText(f)}`;
      const watched = d.funds.filter((f) => f.watched);
      const open = d.funds.filter((f) => (f.lump || f.sip) && !f.watched);
      const checked = new Date(d.checkedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      return [
        `*International funds: ${d.open} of ${d.total} open*`,
        ...(watched.length ? ['★ Watching', ...watched.map(line)] : []),
        ...(open.length ? [watched.length ? 'Also open' : 'Open now', ...open.slice(0, 12).map(line)] : []),
        open.length > 12 ? `…and ${open.length - 12} more on the dashboard` : null,
        `_Checked ${checked}, from Kuvera’s fund data. Confirm in your app before investing._`
      ].filter(Boolean).join('\n');
    }
  },
  {
    test: /portfolio|investments?\b|mutual funds?|\bstocks?\b|holdings/,
    reply: async () => {
      const p = await currentPortfolio().catch(() => null);
      if (!p?.hasHoldings) return 'Kosh doesn’t have your holdings yet.';
      const t = p.totals;
      return [`*Portfolio ${money(t.valuePaise)}*`, t.dayChangePaise !== null ? `• ${signed(t.dayChangePaise)} on the latest trading day` : null,
        t.gainPct !== null ? `• ${signed(t.gainPaise)} (${(t.gainPct * 100).toFixed(1)}%) overall` : null].filter(Boolean).join('\n');
    }
  }
];

// Ask Kosh's answer (lib/ask.js runQuery) as WhatsApp text.
export function formatAnswer(r) {
  const lines = [];
  if (r.title) lines.push(`*${r.title}*`);
  if (r.metric === 'count') lines.push(`${plural(r.count, 'payment')}, ${money(r.totalPaise)}`);
  else if (r.metric !== 'list' && r.metric !== 'biggest') lines.push(`${r.metric === 'received' ? 'Received' : 'Total'}: *${money(r.totalPaise)}* (${plural(r.count, 'payment')})`);
  if (r.groups?.length) {
    const label = (g) => (r.groupBy === 'category' ? LABEL.get(g.key) ?? (g.key === 'income' ? 'Money in' : 'Other') : g.label);
    lines.push(...r.groups.slice(0, 8).map((g) => `• ${label(g)}: ${r.metric === 'count' ? plural(g.count, 'payment') : money(g.amountPaise)}`));
    if (r.groups.length > 8) lines.push(`…and ${r.groups.length - 8} more`);
  } else if (r.payments?.length) {
    lines.push(...r.payments.slice(0, 8).map((p) => `• ${day(p.date)} · ${p.merchant}: ${money(p.amountPaise)}${p.card ? ' (card)' : ''}`));
    if (r.payments.length > 8) lines.push(`…and ${r.payments.length - 8} more on the dashboard`);
  } else if (!r.count) lines.push('No payments match.');
  if (r.filters?.from && r.filters?.to) lines.push(`_${day(r.filters.from)} to ${day(r.filters.to)}${r.partial && r.dataFrom ? `; Kosh’s records start ${day(r.dataFrom)}` : ''}_`);
  return lines.join('\n');
}

export async function answerText(question, { now = new Date(), load = loadSummary, askKosh = ask } = {}) {
  const text = String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!text) return HELP_TEXT;
  const q = text.toLowerCase().replace(/[’']/g, '');
  const quick = QUICK.find((x) => x.test.test(q));
  let reply;
  if (quick) {
    const summary = quick.reply.length ? await load(now) : null;
    reply = await quick.reply(summary, q);
  } else {
    const answer = await askKosh(text, now);
    reply = answer.error ? `${answer.error}\n\nOr try: net worth, balance, spent, what’s due, budgets, savings, loan, PPF, EPF.` : formatAnswer(answer);
  }
  return reply.length > MAX_REPLY ? `${reply.slice(0, MAX_REPLY - 1)}…` : reply;
}
