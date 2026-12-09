import { PAYMENT_ID } from './categories.js';
import { redis } from './redis.js';

// A note and tags on any one payment, by its id: an SMS or card alert, a statement row, or one added
// by hand. Kept apart from the payment itself (hash dhan:tx:notes: id -> { note, tags }) so SMS and
// statement rows, which Kosh never rewrites, can carry them too. Notes are yours alone: they show on
// the dashboard and in the CSV export, and are never sent to Gemini.

const NOTES_KEY = 'dhan:tx:notes';
const MAX_NOTE = 140;
const MAX_TAGS = 6;
const MAX_TAG = 24;

export const cleanNote = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE);

// "Goa trip, #office" → ["goa-trip", "office"]: lower case, words joined by hyphens, no repeats.
export function cleanTags(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,\n]|\s+(?=#)/);
  const tags = [];
  for (const raw of list) {
    const tag = String(raw ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, MAX_TAG).replace(/-+$/, '');
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length === MAX_TAGS) break;
  }
  return tags;
}

export async function loadNotes() {
  const flat = (await redis(['HGETALL', NOTES_KEY])).result ?? [];
  const notes = new Map();
  for (let i = 0; i + 1 < flat.length; i += 2) {
    try {
      const value = JSON.parse(flat[i + 1]);
      const note = cleanNote(value?.note);
      const tags = cleanTags(value?.tags ?? []);
      if (note || tags.length) notes.set(flat[i], { note: note || null, tags });
    } catch { /* skip a damaged entry */ }
  }
  return notes;
}

// Each payment with its note and tags, when it has any.
export const withNotes = (transactions, notes) => (notes.size ? transactions.map((tx) => (tx?.id && notes.has(tx.id) ? { ...tx, ...notes.get(tx.id) } : tx)) : transactions);

// { id, note, tags }: tags as a list or as text with commas. Both empty takes the note away.
export async function setNote(body) {
  const id = String(body.id ?? '');
  if (!PAYMENT_ID.test(id)) return { error: 'Say which payment.' };
  if (String(body.note ?? '').length > 400 || String(body.tags ?? '').length > 400) return { error: 'Keep the note and tags short.' };
  const note = cleanNote(body.note);
  const tags = cleanTags(body.tags ?? []);
  if (!note && !tags.length) {
    await redis(['HDEL', NOTES_KEY, id]);
    return { ok: true, message: 'Cleared the note.' };
  }
  await redis(['HSET', NOTES_KEY, id, JSON.stringify({ note, tags })]);
  return { ok: true, message: 'Saved the note.' };
}

export const dropNote = (id) => redis(['HDEL', NOTES_KEY, id]);

// When a hand-added payment is replaced by its SMS (lib/manual.js), its note goes with it.
export async function moveNote(fromId, toId) {
  const own = (await redis(['HGET', NOTES_KEY, fromId])).result;
  if (!own) return;
  await redis(['HDEL', NOTES_KEY, fromId]);
  await redis(['HSETNX', NOTES_KEY, toId, own]);
}
