import { ALERT_ID, hide, unhideAll } from '../lib/alerts.js';
import { answerForDashboard } from '../lib/bot.js';
import { isAuthenticated } from '../lib/auth.js';
import { setBudget } from '../lib/budgets.js';
import { CATEGORY_IDS, PAYMENT_ID, setOverride, setSingle } from '../lib/categories.js';
import { EPF_KEY, epfReply, ingestEpf, removeEpf } from '../lib/epf.js';
import { setIntlWatch } from '../lib/intl.js';
import { addManual, editManual, removeManual } from '../lib/manual.js';
import { exportCsv, listTransactions } from '../lib/list.js';
import { setNote } from '../lib/notes.js';
import { loadYearReview } from '../lib/review.js';
import { guessPendingCategories, loadSummary } from '../lib/statements.js';
import { addPpfDeposit, addToGoal, removeAsset, removeCash, removeGoal, removeLoan, removePpf, removePpfDeposit, setAsset, setCash, setGoal, setLoan, setPpf } from '../lib/wealth.js';

// GET   everything the dashboard shows
// POST  { merchant, category }  file every payment to this merchant (past and future) under a category;
//                               category "auto" goes back to the rules / AI guess.
//       { id, category }        file that one payment only; "auto" takes the choice away.
//       { action: "guess" }     let the AI sort merchants nothing recognised yet (needs GEMINI_API_KEY).
//       { action: "ask", question }  answer a question about your money (lib/bot.js answerForDashboard):
//                               a payments lookup, or { text }. Free-form questions need GEMINI_API_KEY.
//       { action: "hide", id }  hide an alert, or mark a repeating charge as not a subscription
//       { action: "unhide" }    show everything hidden again
//       { action: "epf", text } save EPF balances pasted from the EPFO WhatsApp bot (lib/epf.js)
//       { action: "epf-remove", key }  forget one PF account
//       { action: "ppf", balancePaise, balanceOn, openedOn, ratePct }  set up PPF (lib/wealth.js)
//       { action: "ppf-deposit", date, paise } / { action: "ppf-deposit-remove", id } / { action: "ppf-remove" }
//       { action: "budget", category, monthlyPaise|null }  set a category budget, or null for the suggestion (lib/budgets.js)
//       { action: "review", fyStart? }  the year in review: the last complete financial year, or the one asked for (lib/review.js)
//       { action: "intl-watch", code, on }  star or unstar an international fund; alerts then cover starred funds (lib/intl.js)
//       { action: "tx-add", kind, amountPaise, merchant, date, account?, category?, force? }  add a payment by hand (lib/manual.js);
//                               account is "cash" or { bank, accountHint, card }; one Kosh seems to have already is refused unless force. { action: "tx-remove", id } takes it out again.
//       { action: "tx-edit", id, kind, amountPaise, merchant, date, account?, category?, force? }  correct a hand-added payment; category left out keeps how it is filed
//       { action: "tx-note", id, note, tags }  a note and tags on any one payment (lib/notes.js); both empty clears them
//       { action: "transactions", q?, month?, category?, kind?, account?, tag?, offset?, limit? }  the full list, filtered, a page at a time (lib/list.js)
//       { action: "export", ...the same filters }  what they match as { csv, filename, count }
//       { action: "asset", id?, name, kind, valuePaise, asOf? } / { action: "asset-remove", id }  something else you own, counted in net worth (lib/wealth.js)
//       { action: "goal", id?, name, targetPaise, by?, track, savedPaise? } / { action: "goal-add", id, paise } / { action: "goal-remove", id }
//                               a savings goal; track is manual, bank, investments or networth (lib/goals.js)
//       { action: "cash", balancePaise } / { action: "cash-remove" }  the cash you have in hand now; Kosh keeps it current from there
//       { action: "loan", id?, lender, kind, outstandingPaise, asOf, ratePct, emiPaise, emiDay } / { action: "loan-remove", id }

async function post(request, response) {
  if (!String(request.headers['content-type'] ?? '').includes('application/json')) return response.status(415).json({ error: 'Send JSON.' });
  let body;
  try { body = typeof request.body === 'string' ? JSON.parse(request.body || '{}') : request.body ?? {}; } catch { return response.status(400).json({ error: 'Invalid JSON.' }); }
  if (body.action === 'guess') return response.status(200).json(await guessPendingCategories());
  if (body.action === 'hide') {
    if (!ALERT_ID.test(String(body.id ?? ''))) return response.status(400).json({ error: 'Say which alert.' });
    await hide(body.id);
    return response.status(200).json({ ok: true });
  }
  if (body.action === 'unhide') {
    await unhideAll();
    return response.status(200).json({ ok: true });
  }
  if (body.action === 'epf') {
    const text = String(body.text ?? '');
    if (text.trim().length < 20 || text.length > 100000) return response.status(400).json({ error: "Paste the EPFO bot's “Your EPF Balance” reply." });
    return epfReply(response, await ingestEpf(text, { source: 'paste' }));
  }
  if (body.action === 'epf-remove') {
    if (!EPF_KEY.test(String(body.key ?? ''))) return response.status(400).json({ error: 'Say which PF account.' });
    await removeEpf(body.key);
    return response.status(200).json({ ok: true });
  }
  const wealth = { budget: setBudget, ppf: setPpf, 'ppf-deposit': addPpfDeposit, 'ppf-deposit-remove': (b) => removePpfDeposit(b.id), 'ppf-remove': removePpf, loan: setLoan, 'loan-remove': (b) => removeLoan(b.id), 'intl-watch': setIntlWatch, 'tx-add': addManual, 'tx-edit': editManual, 'tx-remove': (b) => removeManual(b.id), 'tx-note': setNote, asset: setAsset, 'asset-remove': (b) => removeAsset(b.id), goal: setGoal, 'goal-add': addToGoal, 'goal-remove': (b) => removeGoal(b.id), cash: setCash, 'cash-remove': removeCash }[body.action];
  if (wealth) {
    const result = await wealth(body);
    return response.status(result.error ? 400 : 200).json(result);
  }
  if (body.action === 'review') {
    const fyStart = body.fyStart === undefined || body.fyStart === null ? null : Number(body.fyStart);
    if (fyStart !== null && !(Number.isInteger(fyStart) && fyStart >= 2000 && fyStart <= 2100)) return response.status(400).json({ error: 'Say which financial year.' });
    return response.status(200).json(await loadYearReview({ fyStart }));
  }
  if (body.action === 'transactions') return response.status(200).json(await listTransactions(body));
  if (body.action === 'export') return response.status(200).json(await exportCsv(body));
  if (body.action === 'ask') {
    const answer = await answerForDashboard(body.question);
    return response.status(answer.error ? 422 : 200).json(answer);
  }

  const merchant = typeof body.merchant === 'string' ? body.merchant.trim().slice(0, 120) : '';
  const category = String(body.category ?? '');
  if (category !== 'auto' && !CATEGORY_IDS.has(category)) return response.status(400).json({ error: 'Pick one of the categories.' });
  if (body.id !== undefined) {
    if (!PAYMENT_ID.test(String(body.id))) return response.status(400).json({ error: 'Say which payment.' });
    await setSingle(String(body.id), category);
    return response.status(200).json({ ok: true });
  }
  if (!merchant) return response.status(400).json({ error: 'Say which merchant.' });
  await setOverride(merchant, category);
  return response.status(200).json({ ok: true });
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (!isAuthenticated(request)) return response.status(401).json({ error: 'Sign in required' });
  try {
    if (request.method === 'GET') return response.status(200).json(await loadSummary());
    if (request.method === 'POST') return await post(request, response);
    return response.status(405).json({ error: 'Method not allowed' });
  } catch {
    return response.status(500).json({ error: 'Could not load your data.' });
  }
}
