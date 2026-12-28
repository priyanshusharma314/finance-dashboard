import { answerFromFigures, route } from './ask.js';
import { loadIntl, statusText } from './intl.js';
import { CATEGORIES, CATEGORY_IDS, KEPT_APART, categorizer, loadCategoryState } from './categories.js';
import { GOAL_TRACK_LABEL, goalsOf } from './goals.js';
import { addManual, lastChatAdded, removeManual } from './manual.js';
import { netWorthOf } from './networth.js';
import { currentPortfolio } from './portfolio.js';
import { loadCategorisedRows, loadSummary } from './statements.js';
import { weeklyText } from './weekly.js';
import { buildTax } from './tax.js';

// Questions in plain words: sent to the Kosh WhatsApp bot (api/ingest/statement.py forwards them as
// { ask_text }; answerText) or typed into Ask Kosh on the dashboard (answerForDashboard).
// 1. Every question goes to Gemini first (lib/ask.js route), which sees only the question and decides
//    what is really being asked: one of the ready answers below (TOPICS, worked out here from the
//    dashboard's own figures), a payments lookup, a general answer of its own, or a question that
//    needs your figures as a whole.
// 2. That last kind goes to Gemini a second time with a digest of your figures (digestOf). This is
//    the only step that sends figures; ASK_SHARE_FIGURES=off switches it off.
// 3. Keywords are only the fallback, for when Gemini is off, over its limit, failing or stumped: a
//    short plain question that matches a topic's `test` gets that answer, and anything else gets
//    the nearest topic, said to be a guess.
// Replies are WhatsApp text: *bold*, _italic_, • lists. The dashboard shows the same text, except a
// payments lookup, which it draws from the lookup itself.

const LABEL = new Map(CATEGORIES.map((c) => [c.id, c.label]));
const MAX_REPLY = 4000;
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = (paise) => rupee.format(Math.round(paise / 100));
const signed = (paise) => `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${money(Math.abs(paise))}`;
const dayYear = (ymd) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const day = (ymd) => new Date(`${ymd}T12:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const istDay = (iso) => day(new Date(Date.parse(iso) + 5.5 * 3600e3).toISOString().slice(0, 10));
const signedPct = (rate) => `${rate > 0 ? '+' : rate < 0 ? '−' : ''}${Math.abs(rate * 100).toFixed(1)}%`;

const HELP_LIST = [
  '*Ask me about your money* in your own words, or send one of these:',
  '• net worth · balance · income',
  '• spent today · spent this month · top merchants · recent payments',
  '• what’s due · credit cards · subscriptions · budgets',
  '• savings rate · emergency fund · invested · goals · weekly summary',
  '• loan · PPF · EPF',
  '• portfolio · my holdings · best fund · worst stock · allocation · capital gains',
  '• international funds · ETF premiums',
  '• to record a payment: “spent 250 cash on chai” or “got 500 from a friend”, and “undo” to take it back',
  '• or anything like “food last month”, “biggest payments this week” or “what is XIRR?”',
].join('\n');
export const HELP_TEXT = `${HELP_LIST}\n\nForward EPFO passbook PDFs, the EPFO “Your EPF Balance” message, ICICI/HDFC statements or CDSL CAS PDFs and I’ll update Kosh.`;
const TRY = 'Try: net worth, balance, spent, what’s due, credit cards, portfolio, best fund, international funds. “help” lists everything.';
const ADVICE = 'Kosh can’t tell you what to buy, sell or hold, or where a price is heading: it isn’t a licensed adviser.\n\nIt can show you the facts to decide with: try “my holdings”, “best fund”, “allocation” or “international funds”.';

// Which holdings a question is about: "fund" covers ETFs, "stock" covers shares, neither means all.
function pickHoldings(p, q) {
  const funds = /\bfunds?\b|\bmf\b|\betfs?\b|\bschemes?\b/.test(q);
  const stocks = /\bstocks?\b|\bshares?\b|\bequit/.test(q);
  const one = funds !== stocks;
  const kinds = !one ? null : funds ? ['fund', 'etf'] : ['stock'];
  return { noun: !one ? 'holding' : funds ? 'fund' : 'stock', list: p.holdings.filter((h) => h.valuePaise != null && (!kinds || kinds.includes(h.kind))) };
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const NO_HOLDINGS = 'Kosh doesn’t have your holdings yet.';
const NOT_ADVICE = 'not a suggestion to buy or sell';

// "Best performing fund", "worst stock", "top gainers today": holdings ranked by their return since
// purchase (or by the latest trading day's move), the leader and the next two.
export function rankReply(p, q) {
  if (!p?.hasHoldings) return NO_HOLDINGS;
  const { noun, list } = pickHoldings(p, q);
  if (!list.length) return `Kosh has no ${noun}s in your holdings.`;
  const worst = /worst|bottom|weakest|lowest|least|\blos|laggard|under[\s-]?perform/.test(q);
  const today = /\btoday|\bdaily\b|\bday\b/.test(q);
  const rate = (h) => (today ? h.dayChangePct : h.gainPaise == null || !h.investedPaise ? null : h.gainPaise / h.investedPaise);
  const ranked = list.map((h) => ({ h, r: rate(h) })).filter((x) => x.r != null).sort((a, b) => (worst ? a.r - b.r : b.r - a.r));
  if (!ranked.length) return today ? `Kosh has no price move for your ${noun}s on the latest trading day.` : `Kosh doesn’t know what you paid for your ${noun}s, so it can’t rank them.`;
  const [{ h: lead, r }, ...rest] = ranked;
  const skipped = list.length - ranked.length;
  return [
    `*${worst ? 'Weakest' : 'Best performing'} ${noun}${today ? ' on the latest trading day' : ''}: ${lead.name}*`,
    today ? `• ${signed(lead.dayChangePaise)} (${signedPct(r)}) on the day · worth ${money(lead.valuePaise)}`
      : `• ${signed(lead.gainPaise)} (${signedPct(r)}) since you bought · worth ${money(lead.valuePaise)}`,
    !today && lead.xirr != null ? `• ${signedPct(lead.xirr)} a year (XIRR)` : null,
    ...(rest.length ? ['Next', ...rest.slice(0, 2).map(({ h, r: next }) => `• ${h.name}: ${signedPct(next)}`)] : []),
    `_Of ${plural(ranked.length, noun)}${skipped ? `; ${skipped} without ${today ? 'a price move' : 'a known cost'} left out` : ''}. ${today ? 'One day’s move' : 'Returns so far'}, ${NOT_ADVICE}._`
  ].filter(Boolean).join('\n');
}

// "My holdings", "list my funds": each one's value and gain, largest first.
export function holdingsReply(p, q) {
  if (!p?.hasHoldings) return NO_HOLDINGS;
  const { noun, list } = pickHoldings(p, q);
  if (!list.length) return `Kosh has no ${noun}s in your holdings.`;
  const total = list.reduce((sum, h) => sum + h.valuePaise, 0);
  const gain = (h) => (h.gainPaise == null || !h.investedPaise ? '' : ` · ${signed(h.gainPaise)} (${signedPct(h.gainPaise / h.investedPaise)})`);
  return [
    `*Your ${noun}s: ${money(total)}*`,
    ...list.slice(0, 15).map((h) => `• ${h.name}: ${money(h.valuePaise)}${gain(h)}`),
    list.length > 15 ? `…and ${list.length - 15} more on the dashboard` : null,
    '_Value now, then gain since you bought._'
  ].filter(Boolean).join('\n');
}

const bankLines = (s) => (s.accounts ?? []).filter((a) => !a.card && a.bank !== 'Cash' && Number.isFinite(a.balancePaise)).map((a) => `• ${a.bank} ••${a.accountHint}: ${money(a.balancePaise)}`);
// Cash in hand, while you keep a balance for it (lib/wealth.js setCash).
const cashLine = (s) => (s.accounts ?? []).filter((a) => !a.card && a.bank === 'Cash' && Number.isFinite(a.balancePaise)).map((a) => `Cash in hand: ${money(a.balancePaise)}`);

// Each ready answer. `about` describes it to the router, which chooses between them. `test` and the
// wider `loose` are keyword matches on the lower-cased question, used only when the router can't. reply(summary, question, deps) returns WhatsApp text; the
// summary is only loaded when the reply takes arguments and `summary` isn't false.
const TOPICS = [
  {
    id: 'help',
    about: 'what the bot can do; also greetings and thanks',
    test: /^(?:hi|hello|hey|help|menu|start|\?)\b|what can (?:you|i) (?:do|ask)/,
    summary: false,
    reply: (_s, _q, { channel }) => (channel === 'dashboard' ? HELP_LIST : HELP_TEXT)
  },
  {
    id: 'thanks',
    about: 'a thank-you or a plain acknowledgement (thanks, ok, got it)',
    test: /^(?:thanks|thank you|thx|ty|ok|okay|great|cool|nice|got it)\b[\s!.]*$/,
    reply: () => 'Anytime. Send “help” to see what I can answer.'
  },
  {
    id: 'cards',
    about: 'credit cards: what is owed on each, the limit left, the last bill and its due date',
    test: /^(?:my |all |show )*(?:credit )?cards?(?: (?:dues?|bills?|outstanding|limits?|balances?|owed))?\s*\??$|^how much do i owe(?: on (?:my )?(?:credit )?cards?)?\s*\??$/,
    loose: /\bcards?\b|credit limit/,
    reply: (s) => {
      const cards = s.cards ?? [];
      if (!cards.length) return 'Kosh hasn’t seen a credit card yet. It learns them from card SMS and statement emails.';
      const known = cards.filter((c) => c.owedPaise !== null);
      const line = (c) => [
        `• ${c.issuer}: ${c.owedPaise === null ? 'amount owed not known yet' : `${money(c.owedPaise)} owed`}`,
        c.availablePaise !== null ? `${money(c.availablePaise)} of ${money(c.limitPaise)} free` : null,
        ISO_DAY.test(c.statement?.dueDate ?? '') ? `last bill ${money(c.statement.totalDuePaise)}, due ${day(c.statement.dueDate)}` : null
      ].filter(Boolean).join(' · ');
      return [known.length ? `*Credit cards: ${money(known.reduce((t, c) => t + c.owedPaise, 0))} owed*` : '*Credit cards*', ...cards.map(line)].join('\n');
    }
  },
  {
    id: 'income',
    about: 'money that came in this month and in recent months, and when salary is expected',
    test: /^(?:my |this months? )*(?:income|salary|earnings|money in)(?: (?:this month|so far))?\s*\??$|^(?:when|has|did) (?:is |will )?(?:my )?salary\b/,
    loose: /income|salary|\bearn|\breceived?\b|credited|money in/,
    reply: (s) => {
      const months = s.cashflow ?? [];
      const earlier = months.filter((m) => !m.current && m.inPaise > 0).slice(-2).reverse();
      const pay = s.upcoming?.salary;
      return [
        `*Money in, ${s.monthLabel}: ${money(months.at(-1)?.inPaise ?? 0)}*`,
        ...earlier.map((m) => `• ${m.label}: ${money(m.inPaise)}`),
        pay ? `Salary expected ${day(pay.date)}${pay.amountPaise ? `, about ${money(pay.amountPaise)}` : ''}.` : null,
        '_Moves between your own accounts aren’t counted._'
      ].filter(Boolean).join('\n');
    }
  },
  {
    id: 'subscriptions',
    about: 'recurring charges Kosh has spotted (subscriptions, autopay) and what they cost a month',
    test: /^(?:my |all |list |show |active )*(?:subscriptions?|recurring (?:payments?|charges?)|autopays?|auto[- ]?debits?)\s*\??$/,
    loose: /subscri|recurring|autopay|auto[- ]?debit|mandate/,
    reply: (s) => {
      const list = s.watch?.subscriptions ?? [];
      if (!list.length) return 'Kosh hasn’t spotted a subscription yet. It needs to see the same charge repeat.';
      return [
        `*Subscriptions: ${money(s.watch.monthlyPaise)} a month*`,
        ...list.slice(0, 12).map((x) => `• ${x.merchant}: ${money(x.amountPaise)} ${x.cadence}${ISO_DAY.test(x.nextDate ?? '') ? `, next ${day(x.nextDate)}` : ''}`),
        list.length > 12 ? `…and ${list.length - 12} more on the dashboard` : null
      ].filter(Boolean).join('\n');
    }
  },
  {
    id: 'invested',
    about: 'how much went into investments this month and in recent months, and the SIPs coming up',
    test: /^(?:how much (?:have i |did i )?)?invest(?:ed)?(?: so far)?(?: this month)?\s*\??$|^(?:my |all |show |list )*sips?\s*\??$/,
    loose: /\bsips?\b|invested|investing/,
    reply: async (s, _q, { loadPortfolio }) => {
      const earlier = (s.cashflow ?? []).filter((m) => !m.current && m.investedPaise > 0).slice(-2).reverse();
      const sips = (s.upcoming?.items ?? []).filter((i) => /sip/i.test(i.kind ?? '')).slice(0, 6);
      const p = await loadPortfolio();
      return [
        `*Invested in ${s.monthLabel}: ${money(s.totals?.investedPaise ?? 0)}*`,
        ...earlier.map((m) => `• ${m.label}: ${money(m.investedPaise)}`),
        ...(sips.length ? ['SIPs coming up', ...sips.map((i) => `• ${day(i.date)} · ${i.merchant}: ${i.approx ? '~' : ''}${money(i.amountPaise)}`)] : []),
        p?.hasHoldings && p.totals.investedPaise ? `What you hold now cost ${money(p.totals.investedPaise)}${p.totals.costCoverage < 0.995 ? ' (holdings with a known cost)' : ''}.` : null,
        '_Counts the payments Kosh filed under investments._'
      ].filter(Boolean).join('\n');
    }
  },
  {
    id: 'top',
    about: 'this month’s top merchants and the biggest single payment',
    test: /^(?:my )?(?:biggest|largest|top) (?:payments?|spends?|expenses?|purchases?|merchants?|shops?)(?: this month)?\s*\??$|^where (?:did|does|is) (?:all )?my money (?:go|going|gone)\s*\??$/,
    loose: /biggest|largest|\btop\b|merchant|where.*money/,
    reply: (s) => {
      const list = s.topMerchants ?? [];
      if (!list.length) return `No spending seen in ${s.monthLabel} yet.`;
      return [
        `*Top merchants, ${s.monthLabel}*`,
        ...list.map((m) => `• ${m.merchant}: ${money(m.spentPaise)}${m.count > 1 ? ` (${m.count} payments)` : ''}`),
        s.biggest ? `Biggest single payment: ${money(s.biggest.amountPaise)} to ${s.biggest.merchant} on ${istDay(s.biggest.receivedAt)}` : null
      ].filter(Boolean).join('\n');
    }
  },
  {
    id: 'recent',
    about: 'the latest few payments and credits',
    test: /^(?:my |show |list )*(?:recent|latest|last)(?: \d+| few)? (?:payments?|transactions?|spends?|txns?)\s*\??$/,
    loose: /recent|latest|transactions?|\btxns?\b/,
    reply: (s) => {
      const list = (s.recent ?? []).slice(0, 8);
      if (!list.length) return 'Kosh hasn’t seen a payment yet.';
      return ['*Latest payments*', ...list.map((t) => `• ${istDay(t.receivedAt)} · ${t.merchant}: ${t.kind === 'credit' ? '+' : '−'}${money(t.amountPaise)}${t.card ? ' (card)' : ''}`)].join('\n');
    }
  },
  {
    id: 'unusual',
    about: 'payments worth a look: new recurring charges, price rises, double charges, unusually large payments',
    test: /unusual|suspicious|charged twice|double charge|duplicate (?:payment|charge)|price (?:rise|hike|increase)|^(?:my |any )?alerts?\s*\??$/,
    loose: /fraud|strange|odd|weird|wrong charge|alert/,
    reply: (s) => {
      const list = (s.watch?.alerts ?? []).slice(0, 8);
      if (!list.length) return 'Nothing unusual lately: no new recurring charges, price rises, double charges or unusually large payments.';
      const text = (a) => (a.type === 'new' ? `New ${a.cadence} charge: ${a.tx.merchant}, ${money(a.tx.amountPaise)}`
        : a.type === 'price' ? `Price went up: ${a.tx.merchant}, ${money(a.fromPaise)} → ${money(a.toPaise)}`
          : a.type === 'duplicate' ? `Charged twice? ${a.tx.merchant}, ${money(a.tx.amountPaise)}`
            : `Larger than usual: ${a.tx.merchant}, ${money(a.tx.amountPaise)}${a.usualPaise ? ` (usually about ${money(a.usualPaise)})` : ''}`);
      return ['*Worth a look*', ...list.map((a) => `• ${istDay(a.at)} · ${text(a)}`)].join('\n');
    }
  },
  {
    id: 'emergency',
    about: 'emergency fund: how many months of usual spending the bank balances cover',
    test: /emergency|rainy day|runway|how long (?:can|will|would) (?:i|my money|my savings) (?:last|survive)/,
    reply: (s) => (s.emergency
      ? [`*Emergency fund: ${s.emergency.months} months of spending*`, `• In the bank: ${money(s.emergency.liquidPaise)}`,
        `• Usual spending: ${money(s.emergency.avgSpendPaise)} a month (average of your last ${plural(s.emergency.basedOn, 'full month')})`].join('\n')
      : 'Kosh needs a full month of spending before it can say how long your bank money would last.')
  },
  {
    id: 'net_worth',
    about: 'net worth: everything owned less everything owed, with the breakdown and the change over a month',
    test: /net\s*worth|what am i worth/,
    loose: /\bworth\b|wealth|assets|how rich|how much (?:money )?do i have/,
    reply: async (s, _q, { loadPortfolio }) => {
      const portfolio = await loadPortfolio();
      const w = netWorthOf(s, portfolio?.hasHoldings ? portfolio.totals.valuePaise : null);
      const parts = [['Bank', w.assets.bank], ['Cash', w.assets.cash], ['Investments', w.assets.investments], ['EPF', w.assets.epf], ['PPF', w.assets.ppf], ['Other assets', w.assets.other]].filter(([, p]) => p);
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
    id: 'balance',
    about: 'the balance in each bank account',
    test: /\b(?:bank )?balances?\b|money in (?:the|my) bank/,
    loose: /\bbank\b|\baccounts?\b|\bcash\b/,
    reply: (s) => {
      const lines = bankLines(s);
      if (!lines.length) return 'Kosh hasn’t seen a bank balance yet. It reads them from bank SMS.';
      const total = (s.accounts ?? []).filter((a) => !a.card && a.bank !== 'Cash' && Number.isFinite(a.balancePaise)).reduce((t, a) => t + a.balancePaise, 0);
      return [`*In the bank: ${money(total)}*`, ...lines, ...cashLine(s)].join('\n');
    }
  },
  {
    id: 'spent',
    about: 'spending so far this month (or today), against last month, with the top categories',
    test: /^(?:how much (?:have i |did i )?)?(?:spent|spend|spending)(?: so far)?(?: (?:today|this month|month))?\s*\??$/,
    loose: /spen[dt]|expens|\bpaid\b|outgo/,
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
    id: 'due',
    about: 'what is due in the next 30 days: SIPs, EMIs, card bills, other bills, and when salary is expected',
    test: /\bdue\b|coming up|upcoming|next (?:emi|sip|bill|payment)s?|bills?\s*\??$/,
    loose: /\bbills?\b|\bemis?\b|to pay/,
    reply: (s) => {
      const u = s.upcoming;
      const items = (u?.items ?? []).filter((i) => i.direction === 'out').slice(0, 10);
      if (!items.length) return 'Nothing Kosh knows of is due in the next 30 days. It learns SIPs, EMIs and bills after seeing them two months running.';
      return [`*Due in the next 30 days: ${money(u.next30OutPaise)}*`, ...items.map((i) => `• ${day(i.date)} · ${i.kind} · ${i.merchant}: ${i.approx ? '~' : ''}${money(i.amountPaise)}${i.late ? ' (not seen yet)' : i.confidence === 'learning' ? ' (learning)' : ''}`),
        u.salary ? `Salary expected ${day(u.salary.date)}.` : null].filter(Boolean).join('\n');
    }
  },
  {
    id: 'budgets',
    about: 'this month’s budgets per category and whether each is on track',
    test: /budget/,
    loose: /overspen|on track/,
    reply: (s) => {
      const list = s.budgets ?? [];
      if (!list.length) return 'No budgets yet: Kosh suggests them after a full month of spending.';
      const word = { over: 'over', fast: 'running fast', ok: 'on track' };
      return [`*Budgets, ${s.monthLabel}*`, ...list.slice(0, 10).map((b) => `• ${LABEL.get(b.id) ?? 'Other'}: ${money(b.spentPaise)} of ${money(b.budgetPaise)} (${word[b.status]})`)].join('\n');
    }
  },
  {
    id: 'savings',
    about: 'savings rate: money in, spent and saved, last month and this month',
    test: /sav(?:ing|ings|ed)\b|savings rate/,
    loose: /\bsave\b|left over|surplus/,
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
    id: 'loan',
    about: 'loans: what is left to pay, the next EMI and how many EMIs remain',
    test: /\bloans?\b|outstanding|emis? left/,
    loose: /\bdebts?\b|borrow|\bowe\b/,
    reply: (s) => {
      const loans = (s.loans ?? []).filter((l) => !l.closed);
      if (!loans.length) return 'No loans set up in Kosh. Add one on the dashboard.';
      return loans.map((l) => [`*${l.lender} loan: ${money(l.outstandingPaise)} left*`, l.nextEmiOn ? `• Next EMI ${money(l.emiPaise)} on ${day(l.nextEmiOn)}` : null,
        l.emisLeft ? `• ${plural(l.emisLeft, 'EMI')} to go, last on ${day(l.lastEmiOn)}` : null].filter(Boolean).join('\n')).join('\n\n');
    }
  },
  {
    id: 'ppf',
    about: 'PPF balance, this year’s deposits and how much more can go in',
    test: /\bppf\b/,
    reply: (s) => (s.ppf
      ? `*PPF ${money(s.ppf.balancePaise)}*\n• Deposited in FY ${s.ppf.fy}: ${money(s.ppf.depositedThisFyPaise)}\n• ${s.ppf.roomLeftPaise ? `${money(s.ppf.roomLeftPaise)} more can go in this year` : 'This year’s ₹1.5 lakh is in'}${s.ppf.accruedPaise ? `\n• Interest building up: ${money(s.ppf.accruedPaise)} (credited 31 March)` : ''}`
      : 'PPF isn’t set up in Kosh yet.')
  },
  {
    id: 'epf',
    about: 'EPF (provident fund) balance, their share and the employer’s',
    test: /\bepf\b|\bpf\b|provident/,
    reply: (s) => (s.epf?.accounts?.length
      ? `*EPF ${money(s.epf.totalPaise)}*\n• Yours: ${money(s.epf.employeePaise)} · Employer: ${money(s.epf.employerPaise)}${s.epf.checkedAt ? `\nAs of ${day(new Date(Date.parse(s.epf.checkedAt) + 5.5 * 3600e3).toISOString().slice(0, 10))}` : ''}`
      : 'No EPF balance yet. Forward me the EPFO bot’s “Your EPF Balance” message.')
  },
  {
    id: 'etf_premium',
    about: 'overseas ETFs on the Indian exchanges: how far each one’s market price is above or below its NAV',
    test: /\betfs?\b.*(?:premium|discount|\bnav\b)|(?:premium|discount) (?:to|over|on|above) (?:the )?nav|^etf premiums?\s*\??$/,
    reply: async () => {
      const d = await loadIntl().catch(() => null);
      const etfs = [...(d?.etfs ?? [])].sort((a, b) => a.premiumPct - b.premiumPct);
      if (!etfs.length) return 'Kosh couldn’t fetch overseas ETF prices just now. Try again in a while.';
      return [
        '*Overseas ETFs: market price against NAV*',
        ...etfs.slice(0, 12).map((e) => `• ${e.name} (${e.symbol}): ${Math.abs(e.premiumPct).toFixed(1)}% ${e.premiumPct >= 0 ? 'above' : 'below'} NAV`),
        etfs.length > 12 ? `…and ${etfs.length - 12} more on the dashboard` : null,
        '_Latest market close against the latest published NAV. A status list, not a suggestion to buy._'
      ].filter(Boolean).join('\n');
    }
  },
  {
    // Before "portfolio", which also answers to "mutual funds".
    id: 'international',
    about: 'which international (overseas) mutual funds are open for new investment, and the starred watchlist',
    test: /international|overseas|foreign funds?|funds? (?:are |is )?open|open funds?|watchlist/,
    loose: /abroad|global|nasdaq|s&p|\bus funds?\b|world/,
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
    id: 'tax',
    about: 'capital gains on their mutual funds this financial year: booked so far, and what selling today would add',
    test: /capital gains?|\bltcg\b|\bstcg\b|tax[- ]?harvest|^(?:my )?tax(?:es)?(?: on (?:my )?(?:funds?|gains?|investments?))?\s*\??$/,
    loose: /\btax/,
    reply: async () => {
      const t = await buildTax().catch(() => null);
      if (!t?.hasFunds) return 'Kosh works out capital gains for mutual funds in your demat account once it has their purchase history. The dashboard’s tax panel has the details.';
      const KIND = { equity: 'Equity funds', other: 'Other funds', debt: 'Debt funds' };
      const rows = (set) => Object.entries(KIND).filter(([k]) => set?.[k] && (set[k].longPaise || set[k].shortPaise))
        .map(([k, label]) => `• ${label}: long-term ${signed(set[k].longPaise)}, short-term ${signed(set[k].shortPaise)}`);
      const booked = rows(t.realised);
      const open = rows(t.unrealised);
      return [
        `*Capital gains on your funds, FY ${t.fy.label}*`,
        'Booked so far (units sold this year)', ...(booked.length ? booked : ['• Nothing sold']),
        'If you sold everything today', ...(open.length ? open : ['• No gain or loss']),
        t.coverage < 0.995 ? `_Covers ${Math.round(t.coverage * 100)}% of your funds by value; the rest lack purchase dates._` : null,
        '_These are gains, not the tax due. The dashboard’s tax panel has the rules and each fund._'
      ].filter(Boolean).join('\n');
    }
  },
  {
    id: 'allocation',
    about: 'how the investments are split across categories (equity, debt, gold, international and so on)',
    test: /allocation|diversif|asset mix|how (?:is|are) my (?:portfolio|money|investments?) (?:split|divided|allocated|spread)/,
    loose: /\bequity\b|\bdebt funds?\b|\bgold\b|\bsplit\b/,
    summary: false,
    reply: async (_s, _q, { loadPortfolio }) => {
      const p = await loadPortfolio();
      if (!p?.hasHoldings) return NO_HOLDINGS;
      const total = p.totals.valuePaise;
      return [`*Where your ${money(total)} is invested*`, ...(p.categories ?? []).map((c) => `• ${c.label}: ${money(c.valuePaise)} (${total ? Math.round((c.valuePaise / total) * 100) : 0}%)`)].join('\n');
    }
  },
  {
    // Before "portfolio" and after "international": a ranking of what you hold.
    id: 'rank',
    about: 'the best or worst performing holdings, by gain since purchase or by the latest trading day’s move',
    test: /\b(?:best|top|worst|bottom|weakest|strongest|highest|lowest)\b.*\b(?:funds?|stocks?|shares?|holdings?|investments?|etfs?|schemes?|performers?)\b|\b(?:funds?|stocks?|shares?|holdings?|investments?|schemes?)\b.*\b(?:best|worst|most|least)\b|\b(?:best|worst|top|under|out)[\s-]?perform|\bgainers?\b|\blosers?\b|\blaggards?\b/,
    summary: false,
    reply: async (_s, q, { loadPortfolio }) => rankReply(await loadPortfolio(), q)
  },
  {
    id: 'holdings',
    about: 'each holding’s current value and gain (all, only funds, or only stocks)',
    test: /holdings|^(?:(?:show|list|what are|give)(?: me)? )?(?:all )?(?:my|all|each|every) (?:mutual )?(?:funds?|stocks?|shares?|etfs?|schemes?)\s*\??$|\b(?:fund|stock|scheme)[\s-]?wise\b|\bper (?:fund|stock)\b/,
    loose: /\bmy (?:funds?|stocks?|shares?|etfs?|schemes?)\b/,
    summary: false,
    reply: async (_s, q, { loadPortfolio }) => holdingsReply(await loadPortfolio(), q)
  },
  {
    id: 'portfolio',
    about: 'the investment portfolio’s total value, the latest day’s change, overall gain and yearly return (XIRR)',
    test: /portfolio|investments?\b|mutual funds?|\bstocks?\b|\bxirr\b|\bcagr\b/,
    loose: /\bfunds?\b|\bshares?\b|invest|\breturns?\b|profit|\bgains?\b|\bnav\b|demat|market/,
    summary: false,
    reply: async (_s, _q, { loadPortfolio }) => {
      const p = await loadPortfolio();
      if (!p?.hasHoldings) return NO_HOLDINGS;
      const t = p.totals;
      return [`*Portfolio ${money(t.valuePaise)}*`, t.dayChangePaise !== null ? `• ${signed(t.dayChangePaise)} on the latest trading day` : null,
        t.gainPct !== null ? `• ${signed(t.gainPaise)} (${(t.gainPct * 100).toFixed(1)}%) overall` : null,
        t.xirr != null ? `• ${signedPct(t.xirr)} a year (XIRR)` : null].filter(Boolean).join('\n');
    }
  }
];
TOPICS.push({
  id: 'week',
  about: 'the weekly summary itself, asked for by name (weekly summary, weekly recap, how was my week): last Monday to Sunday against the week before. Not a question about one category, shop or amount in a week',
  test: /\bweekly (?:summary|recap|report)\b|how was (?:my|the|last) week/,
  summary: false,
  reply: async (_s, _q, { now }) => weeklyText(await loadCategorisedRows(), now)
});
TOPICS.push({
  id: 'goals',
  about: 'savings goals set up in Kosh: how far along each one is, what is left, and how much a month it needs to be reached by its date',
  test: /\bgoals?\b/,
  loose: /\btargets?\b|saving (?:up )?for\b/,
  reply: async (s, _q, { loadPortfolio, now }) => {
    if (!(s.goals ?? []).length) return 'No goals set up in Kosh yet. Add one on the dashboard, under Goals.';
    const portfolio = (s.goals ?? []).some((g) => g.track === 'investments' || g.track === 'networth') ? await loadPortfolio() : null;
    const worth = netWorthOf(s, portfolio?.hasHoldings ? portfolio.totals.valuePaise : null);
    return goalsOf(s.goals, worth, { now }).map((g) => {
      if (g.currentPaise === null) return `*${g.name}*: aiming for ${money(g.targetPaise)}`;
      const head = g.reached ? `*${g.name}: reached* (${money(g.currentPaise)} of ${money(g.targetPaise)})` : `*${g.name}: ${g.pct}%* (${money(g.currentPaise)} of ${money(g.targetPaise)})`;
      const lines = g.reached ? [] : [`• ${money(g.leftPaise)} to go`,
        g.overdue ? `• The date (${dayYear(g.by)}) has passed` : g.perMonthPaise ? `• ${money(g.perMonthPaise)} a month reaches it by ${dayYear(g.by)}` : null];
      return [head, ...lines, g.track === 'manual' ? null : `_Follows your ${GOAL_TRACK_LABEL[g.track].toLowerCase()}_`].filter(Boolean).join('\n');
    }).join('\n\n');
  }
});
const TOPIC = new Map(TOPICS.map((t) => [t.id, t]));
const ROUTABLE = TOPICS.filter((t) => t.about).map(({ id, about }) => ({ id, about }));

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

// Whether the bot may send Gemini a digest of your figures (on unless ASK_SHARE_FIGURES is off/no/0/false).
export const sharesFigures = () => !/^(?:off|no|0|false)$/i.test(String(process.env.ASK_SHARE_FIGURES ?? '').trim());

// What Gemini is given for step 3: totals in rupees, and the names of funds, shops, banks and
// lenders. Left out on purpose: account and card numbers, who pays your salary, and who you send
// money to. A payee is named only when its category marks it as a business (SHOPS); transfers of either kind,
// rent and anything unsorted ("other", often a person paid by UPI) appear as amounts only.
const SHOPS = new Set(['food', 'groceries', 'travel', 'bills', 'shopping', 'subscriptions', 'health', 'entertainment', 'investments']);
export function digestOf(s, p, now = new Date()) {
  const rs = (paise) => (Number.isFinite(paise) ? Math.round(paise / 100) : null);
  const pct = (rate) => (Number.isFinite(rate) ? Math.round(rate * 1000) / 10 : null);
  const label = (id) => LABEL.get(id) ?? 'Other';
  const w = netWorthOf(s, p?.hasHoldings ? p.totals.valuePaise : null);
  const history = s.netWorthHistory ?? [];
  const step = Math.max(1, Math.ceil(history.length / 12));
  const named = new Set(['SIP', 'EMI', 'Card bill', 'Subscription', 'Bill']);
  const t = s.totals ?? {};
  return {
    today: new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10),
    this_month: {
      month: s.monthLabel, spent: rs(t.spentPaise), spent_today: rs(t.spentTodayPaise), spent_by_this_day_last_month: rs(t.lastMonthToDatePaise), invested: rs(t.investedPaise),
      spent_by_category: Object.fromEntries((s.categories?.spending ?? []).map((c) => [label(c.id), rs(c.spentPaise)])),
      top_shops: (s.topMerchants ?? []).filter((m) => SHOPS.has(m.category)).map((m) => ({ name: m.merchant, spent: rs(m.spentPaise), payments: m.count }))
    },
    months: (s.cashflow ?? []).filter((m) => m.inPaise || m.spentPaise || m.investedPaise).slice(-12)
      .map((m) => ({ month: m.month, money_in: rs(m.inPaise), spent: rs(m.spentPaise), invested: rs(m.investedPaise), saved: rs(m.savedPaise), savings_rate_pct: m.ratePct, ...(m.current ? { so_far: true } : {}), ...(m.partial ? { records_start_this_month: true } : {}) })),
    bank_accounts: (s.accounts ?? []).filter((a) => !a.card && a.bank !== 'Cash').map((a) => ({ bank: a.bank, balance: rs(a.balancePaise) })),
    // Goals go without their names, like other assets.
    goals: goalsOf(s.goals, w, { now }).map((g) => ({ follows: GOAL_TRACK_LABEL[g.track], target: rs(g.targetPaise), so_far: rs(g.currentPaise), left: rs(g.leftPaise), reached: g.reached, reach_by: g.by, needs_per_month: rs(g.perMonthPaise) })),
    // Other assets go by their type only: the names are yours.
    other_assets: (s.otherAssets ?? []).map((a) => ({ type: a.kind, value: rs(a.valuePaise), value_as_on: a.asOf })),
    credit_cards: (s.cards ?? []).map((c) => ({ card: c.issuer, owed: rs(c.owedPaise), limit: rs(c.limitPaise), last_bill: rs(c.statement?.totalDuePaise), bill_due_on: c.statement?.dueDate ?? null })),
    loans: (s.loans ?? []).filter((l) => !l.closed).map((l) => ({ lender: l.lender, left_to_pay: rs(l.outstandingPaise), emi: rs(l.emiPaise), rate_pct: l.ratePct ?? null, next_emi_on: l.nextEmiOn ?? null, emis_left: l.emisLeft ?? null, last_emi_on: l.lastEmiOn ?? null })),
    ppf: s.ppf ? { balance: rs(s.ppf.balancePaise), deposited_this_year: rs(s.ppf.depositedThisFyPaise), room_left_this_year: rs(s.ppf.roomLeftPaise) } : null,
    epf: s.epf?.accounts?.length ? { total: rs(s.epf.totalPaise), your_share: rs(s.epf.employeePaise), employer_share: rs(s.epf.employerPaise) } : null,
    net_worth: { total: rs(w.totalPaise), bank: rs(w.assets.bank), cash_in_hand: rs(w.assets.cash), investments: rs(w.assets.investments), epf: rs(w.assets.epf), ppf: rs(w.assets.ppf), other_assets: rs(w.assets.other), owed_on_cards: rs(w.owed.cards), owed_on_loans: rs(w.owed.loans),
      not_counted: w.missing.map((m) => m.replace(/\s*••.*$/, '')), history: history.filter((_, i) => i % step === 0 || i === history.length - 1).map((h) => ({ date: h.date, total: rs(h.totalPaise) })) },
    emergency_fund: s.emergency ? { months_of_spending_covered: s.emergency.months, usual_monthly_spending: rs(s.emergency.avgSpendPaise) } : null,
    budgets: (s.budgets ?? []).map((b) => ({ category: label(b.id), spent: rs(b.spentPaise), budget: rs(b.budgetPaise), status: b.status })),
    subscriptions: (s.watch?.subscriptions ?? []).slice(0, 20).map((x) => ({ ...(SHOPS.has(x.category) ? { name: x.merchant } : {}), amount: rs(x.amountPaise), every: x.cadence, next_on: x.nextDate ?? null })),
    due_in_next_30_days: (s.upcoming?.items ?? []).filter((i) => i.direction === 'out').slice(0, 20).map((i) => ({ on: i.date, kind: i.kind, ...(named.has(i.kind) ? { name: i.merchant } : {}), amount: rs(i.amountPaise) })),
    salary_expected: s.upcoming?.salary ? { on: s.upcoming.salary.date, amount: rs(s.upcoming.salary.amountPaise) } : null,
    investments: p?.hasHoldings ? {
      value: rs(p.totals.valuePaise), cost: rs(p.totals.investedPaise), gain: rs(p.totals.gainPaise), gain_pct: pct(p.totals.gainPct), yearly_return_xirr_pct: pct(p.totals.xirr), change_on_latest_trading_day: rs(p.totals.dayChangePaise),
      split: Object.fromEntries((p.categories ?? []).map((c) => [c.label, rs(c.valuePaise)])),
      holdings: p.holdings.filter((h) => h.valuePaise != null).slice(0, 40).map((h) => ({ name: h.name, type: h.kind, value: rs(h.valuePaise), cost: rs(h.investedPaise), gain_pct: h.gainPaise != null && h.investedPaise ? pct(h.gainPaise / h.investedPaise) : null, yearly_return_xirr_pct: pct(h.xirr), latest_day_pct: pct(h.dayChangePct) }))
    } : null
  };
}

// --- Recording a payment from a message ----------------------------------------------------------
// "spent 250 on chai" → a hand-added payment (lib/manual.js), cash unless a bank or card is named.
// The reply says exactly what was saved and how it was filed, and "undo" takes the last one out.

// Which of the accounts Kosh knows a few words ("hdfc", "axis card", "sbi 1234") mean.
export function matchAccount(words, accounts = []) {
  const text = String(words ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || /^cash\b|\bin cash\b|\bby cash\b/.test(text)) return { account: 'cash' };
  const digits = text.match(/\d{3,6}/)?.[0] ?? null;
  const wantsCard = /\b(?:card|cc)\b/.test(text);
  let found = accounts.filter((a) => a.bank !== 'Cash' && !a.fromStatements && text.includes(a.bank.toLowerCase().split(/\s+/)[0]));
  if (digits) found = found.filter((a) => a.accountHint && (a.accountHint.endsWith(digits) || digits.endsWith(a.accountHint)));
  const cards = found.filter((a) => a.card);
  const banks = found.filter((a) => !a.card);
  // "sbi" alone means the bank account when there is one; "sbi card" means the card.
  const pool = wantsCard ? cards : banks.length ? banks : cards;
  if (pool.length === 1) return { account: { bank: pool[0].bank, accountHint: pool[0].accountHint ?? null, card: Boolean(pool[0].card) }, label: `${pool[0].bank}${pool[0].accountHint ? ` ••${pool[0].accountHint}` : ''}` };
  const names = accounts.filter((a) => a.bank !== 'Cash' && !a.fromStatements).map((a) => `${a.bank}${a.accountHint ? ` ••${a.accountHint}` : ''}`);
  return { error: `Kosh couldn’t tell which account “${String(words).trim().slice(0, 40)}” is, so nothing was added. Say cash${names.length ? `, or one of: ${names.join(', ')}` : ''}.` };
}

const istToday = (now) => new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
const dayWord = (ymd, now) => (ymd === istToday(now) ? 'Today' : ymd === istToday(new Date(now.getTime() - 864e5)) ? 'Yesterday' : day(ymd));
const UNDO_HINT = { whatsapp: '_Say “undo” to take it out._', dashboard: '_Ask “undo” to take it out, or use remove in the Transactions list._' };

// How a payment would be filed, in words: "Food & dining", "Investments (not counted as spending)".
async function filedAs(transaction) {
  const { id, source } = categorizer(await loadCategoryState())(transaction);
  const label = CATEGORIES.find((c) => c.id === id)?.label ?? 'Other';
  return `${label}${KEPT_APART.has(id) ? ' (not counted as spending)' : source === null ? ' for now' : ''}`;
}

async function addFromChat(a, { now, load, channel }, tools) {
  const kind = a.direction === 'in' ? 'credit' : 'debit';
  const amountPaise = Math.round(Number(a.amount) * 100);
  const date = ISO_DAY.test(a.date) ? a.date : istToday(now);
  const place = matchAccount(a.account, /^\s*(?:cash)?\s*$/i.test(a.account ?? '') ? [] : (await load(now)).accounts);
  if (place.error) return place.error;
  const merchant = String(a.payee ?? '').replace(/\s+/g, ' ').trim() || (kind === 'debit' ? 'Cash spend' : 'Cash received');
  const category = kind === 'debit' && CATEGORY_IDS.has(a.category) ? a.category : 'auto';
  const saved = await tools.add({ kind, amountPaise, merchant, date, account: place.account, category, via: channel === 'dashboard' ? 'ask' : 'whatsapp' }, now);
  if (saved.duplicate) return `${saved.error}\n\nNothing was added. If it is a different payment, add it from the dashboard and tick “Add it anyway”.`;
  if (saved.error) return `${saved.error}\n\nNothing was added.`;
  const where = place.account === 'cash' ? 'Cash' : place.label;
  const filed = kind === 'debit' ? ` · ${await tools.filed(saved.transaction ?? { merchant, pickedCategory: category })}` : '';
  return `*Added: ${kind === 'credit' ? '+' : '−'}${money(amountPaise)} · ${kind === 'credit' ? 'from ' : ''}${merchant}*\n${dayWord(date, now)} · ${where}${filed}\n${UNDO_HINT[channel] ?? UNDO_HINT.whatsapp}`;
}

async function undoFromChat({ now }, tools) {
  const last = await tools.last(now);
  if (!last) return 'There’s nothing added from here in the last day to undo. Payments you added by hand have a remove link in the dashboard’s Transactions list.';
  const gone = await tools.remove(last.id);
  if (gone.error) return gone.error;
  return `*Removed: ${last.kind === 'credit' ? '+' : '−'}${money(last.amountPaise)} · ${last.merchant}*\nIt no longer counts.`;
}

// When Gemini can't be asked, one plain form still works: "spent 250 on chai", "got 500 from a friend".
const ADD_LINE = /^(add(?:ed)?|spent|paid|gave|received|got)\s+(?:₹|rs\.?\s*|inr\s*)?([\d,]+(?:\.\d{1,2})?)(k)?(?:\s+(?:rupees|rs|bucks))?\b\s*(.*)$/i;
function plainAdd(text, now) {
  const m = ADD_LINE.exec(text);
  if (!m) return null;
  const amount = Number(m[2].replace(/,/g, '')) * (m[3] ? 1000 : 1);
  if (!(amount > 0)) return null;
  const yesterday = /\byesterday\b/i.test(m[4]);
  const payee = m[4].replace(/\b(?:yesterday|today|in cash|by cash|cash)\b/gi, ' ').replace(/^\s*(?:on|for|to|at|from)\s+/i, '').replace(/\s+/g, ' ').trim();
  return { direction: /^(?:received|got)$/i.test(m[1]) ? 'in' : 'out', amount, payee, date: istToday(yesterday ? new Date(now.getTime() - 864e5) : now), account: 'cash', category: 'auto' };
}
const UNDO_LINE = /^(?:undo|(?:remove|delete) (?:that|it|the last one))\b/i;

const WHY = { busy: 'Gemini was busy just now', reply: 'Gemini’s reply didn’t come through', limit: 'Gemini’s free limit is used up for the moment', key: 'Gemini refused the API key', request: 'Gemini rejected the request' };
const EXPLAIN = /^(?:what(?:s| is| are| does| do)\b|how (?:does|do|is|are)\b|why\b|explain\b|define\b|meaning of\b|difference between\b|tell me about\b)/;
const ABOUT_YOU = /\b(?:my|i|me|mine|ive|im|due|open|can you)\b/;
// For the keyword fallback: words that ask for more than a ready figure (a what-if, a projection, a
// comparison, a judgement). "What will my net worth be in 10 years if I keep saving?" names net
// worth but isn't asking for it, so a keyword match on it is only ever offered as a guess.
const BEYOND = /\b(?:if|after|before|until|unless|suppose|assuming|will|would|could|should|can i|expect(?:ed)?|project(?:ed|ion)?|forecast|predict|estimate|compare|compared|than|versus|vs|why|how (?:long|many|soon|far)|enough|afford|on track|too (?:much|high|low|little|many)|\d+ ?(?:years?|yrs?|months?|weeks?|days?)|by (?:\d{4}|next|the end)|since|between|average|trend|grow(?:th|ing|s)?|increas\w*|decreas\w*|chang\w*|more|less|better|worse|retire\w*|goal|target|last (?:year|month|week|quarter)|this year)\b/;
const directly = (q) => !(EXPLAIN.test(q) && !ABOUT_YOU.test(q)) && !BEYOND.test(q) && q.split(' ').length <= 12;

// The words a routed topic's reply looks for, rebuilt from the router's choices.
function phraseFor(r) {
  const noun = r.scope === 'funds' ? 'fund' : r.scope === 'stocks' ? 'stock' : 'holding';
  if (r.topic === 'rank') return `${r.direction === 'worst' ? 'worst' : 'best'} ${noun}${r.period === 'today' ? ' today' : ''}`;
  if (r.topic === 'holdings') return `my ${noun}s`;
  if (r.topic === 'spent') return r.period === 'today' ? 'spent today' : 'spent this month';
  return '';
}

async function run(topic, q, deps) {
  const summary = topic.reply.length && topic.summary !== false ? await deps.load(deps.now) : null;
  return topic.reply(summary, q, deps);
}

// The answer to a question: { lookup } for a payments lookup (lib/ask.js runQuery), otherwise { text }.
async function resolve(question, { now = new Date(), load = loadSummary, ask = route, figures = answerFromFigures, share = sharesFigures(), loadPortfolio = () => currentPortfolio().catch(() => null), channel = 'whatsapp', manual = {} } = {}) {
  const text = String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const q = text.toLowerCase().replace(/[’']/g, '');
  const deps = { now, load, loadPortfolio, channel };
  const tools = { add: addManual, remove: removeManual, last: lastChatAdded, filed: filedAs, ...manual };
  const r = await ask(text, now, { topics: ROUTABLE });
  if (r.kind === 'add') return { text: await addFromChat(r.add, deps, tools) };
  if (r.kind === 'undo') return { text: await undoFromChat(deps, tools) };
  if (r.kind === 'topic' && TOPIC.has(r.topic)) return { text: await run(TOPIC.get(r.topic), phraseFor(r), deps) };
  if (r.kind === 'lookup') return { lookup: r.result };
  if (r.kind === 'general') return { text: `${r.answer}\n\n_A general answer from Gemini, not from your Kosh figures._` };
  if (r.kind === 'advice') return { text: ADVICE };
  if (r.kind === 'figures' && share) {
    const [summary, portfolio] = await Promise.all([load(now), loadPortfolio()]);
    const f = await figures(text, digestOf(summary, portfolio, now), now);
    if (f.answer) return { text: `${f.answer}\n\n_Worked out by Gemini from your Kosh figures. Check anything important on the dashboard._` };
    if (f.missing) return { text: `${f.missing}\n\n${TRY}` };
  }
  // Gemini couldn't be asked: the one plain way of recording a payment still works.
  if (r.error) {
    const plain = plainAdd(text, now);
    if (plain) return { text: await addFromChat(plain, deps, tools) };
    if (UNDO_LINE.test(text)) return { text: await undoFromChat(deps, tools) };
  }
  // Gemini is off, failing or stumped: keywords. A short plain question that names a topic gets that
  // answer when Gemini couldn't be asked; otherwise the nearest topic, said to be a guess.
  const named = TOPICS.find((t) => t.test.test(q));
  if (named && r.error && directly(q)) return { text: await run(named, q, deps) };
  const near = named ?? TOPICS.find((t) => t.loose?.test(q));
  // Say when the guess is because Gemini didn't answer, so asking again is worth it.
  const why = r.error && r.reason !== 'off' ? `${WHY[r.reason] ?? 'Gemini didn’t answer just now'}, so this is the closest thing Kosh has. Ask again in a minute for a proper answer.` : 'The closest thing Kosh has:';
  if (near) return { text: `_${why}_\n${await run(near, q, deps)}` };
  if (r.reason === 'off') return { text: `Kosh didn’t recognise that. It answers freer questions once GEMINI_API_KEY is set in Vercel.\n\n${TRY}` };
  return { text: `${r.error ?? 'Kosh couldn’t work that out from what it tracks.'}\n\n${TRY}` };
}

const clip = (text) => (text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY - 1)}…` : text);

// The WhatsApp bot's reply.
export async function answerText(question, options = {}) {
  if (!String(question ?? '').trim()) return HELP_TEXT;
  const a = await resolve(question, { ...options, channel: 'whatsapp' });
  return clip(a.lookup ? formatAnswer(a.lookup) : a.text);
}

// Ask Kosh on the dashboard: the lookup itself (drawn there as figures and bars), or { text }.
export async function answerForDashboard(question, options = {}) {
  if (String(question ?? '').trim().length < 3) return { error: 'Ask a question about your money.' };
  const a = await resolve(question, { ...options, channel: 'dashboard' });
  return a.lookup ?? { text: clip(a.text) };
}
