import { redis } from './redis.js';

// Messages the Kosh WhatsApp bot starts by itself (alerts), as opposed to replies.
// WhatsApp delivers a bot's own free-text message only within 24 hours of your last message to it,
// and accepts a late one without saying it was dropped. So the webhook notes when you last wrote
// (api/ingest/statement.py), and an alert goes one of three ways:
//   inside that day            a normal text message
//   outside, template set      an approved template whose body has one variable, which receives the
//                              alert on a single line
//   outside, no template       kept, and sent ahead of the bot's next reply to you
// A template's own wording is fixed at Meta and says what the message is about, so each kind of message
// has its own: WHATSAPP_ALERT_TEMPLATE for international fund alerts ("Kosh update on your
// international funds: {{1}} …") and WHATSAPP_WEEKLY_TEMPLATE for the weekly summary. A kind without
// one waits for your next message rather than going out under another kind's wording.
// Uses the bot's own settings: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ALLOWED_FROM.

const LAST_KEY = 'dhan:wa:last';
const PENDING_KEY = 'dhan:wa:pending';
const WINDOW_MS = 23.5 * 60 * 60 * 1000;
const KEEP = 5;

export const noteInbound = (now = Date.now()) => redis(['SET', LAST_KEY, String(now)]);

async function loadPending() {
  try { const list = JSON.parse((await redis(['GET', PENDING_KEY])).result ?? '[]'); return Array.isArray(list) ? list : []; } catch { return []; }
}

// Alerts that were waiting for you to write; reading them clears them.
export async function takePending() {
  const list = await loadPending();
  if (list.length) await redis(['DEL', PENDING_KEY]);
  return list;
}

async function post(body) {
  const version = process.env.WHATSAPP_API_VERSION || 'v23.0';
  const response = await fetch(`https://graph.facebook.com/${version}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
    signal: AbortSignal.timeout(8000)
  });
  return response.ok;
}

// Returns how the alert went: 'sent', 'template', 'queued' or 'off' (the bot isn't set up).
// `template` is the name of the template to use outside the 24 hours (null for none); left out, it is
// the international funds one. `language` is that template's language code.
export async function sendAlert(text, { now = Date.now(), template = process.env.WHATSAPP_ALERT_TEMPLATE, language = process.env.WHATSAPP_ALERT_TEMPLATE_LANG } = {}) {
  const to = String(process.env.WHATSAPP_ALLOWED_FROM ?? '').split(',').map((n) => n.replace(/\D/g, '')).find(Boolean);
  if (!to || !process.env.WHATSAPP_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) return 'off';
  const last = Number((await redis(['GET', LAST_KEY]).catch(() => ({}))).result) || 0;
  try {
    if (now - last < WINDOW_MS && await post({ to, type: 'text', text: { body: text.slice(0, 4000) } })) return 'sent';
    if (template) {
      // A template variable can't hold line breaks or formatting marks.
      const line = text.replace(/[*_]|• /g, '').replace(/\s*\n\s*/g, ' · ').replace(/\s{2,}/g, ' ').slice(0, 900);
      const sent = await post({ to, type: 'template', template: { name: template, language: { code: language || 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: line }] }] } });
      if (sent) return 'template';
    }
  } catch { /* fall through to the queue */ }
  await redis(['SET', PENDING_KEY, JSON.stringify([...(await loadPending()), text].slice(-KEEP))]);
  return 'queued';
}
