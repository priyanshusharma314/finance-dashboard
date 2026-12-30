import crypto from 'node:crypto';
import { parseBankAlert } from '../../lib/sms-parser.js';
import { readWithAi } from '../../lib/sms-ai.js';
import { parseCardAlert, parseCardStatement } from '../../lib/card-alerts.js';
import { answerText } from '../../lib/bot.js';
import { noteInbound, takePending } from '../../lib/whatsapp.js';
import { epfReply, ingestEpf, looksLikeEpf } from '../../lib/epf.js';
import { redis } from '../../lib/redis.js';
import { absorbManual } from '../../lib/manual.js';

function constantTimeEqual(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// A card alert stored before its limit figures could be read gets them when the email is sent again
// (resetCards in the Gmail script). The row is swapped by value, so concurrent pushes are safe.
async function fillLimits(transaction) {
  const stored = (await redis(['LRANGE', 'dhan:transactions', '0', '2999'])).result ?? [];
  const old = stored.find((row) => row.includes(transaction.id) && JSON.parse(row).id === transaction.id);
  if (!old || Number.isFinite(JSON.parse(old).availableLimitPaise)) return;
  if (Number((await redis(['LREM', 'dhan:transactions', '1', old])).result) === 1) {
    await redis(['LPUSH', 'dhan:transactions', JSON.stringify(transaction)]);
  }
}

// POST /api/ingest/sms — accepts ICICI and HDFC alerts; the bank is detected from the message. Other
// banks and new wordings are read by Gemini when GEMINI_API_KEY is set (lib/sms-ai.js).
//   { sms_text }                    an SMS forwarded by the iPhone Shortcut
//   { email_text, received_at }     a credit card spend alert email (SBI Card, Axis, ICICI, RBL) or SBI Card's monthly
//                                   statement email (amounts due only; kept in dhan:card:statements); ICICI's
//                                   statement email and Google Pay's card bill notice (Axis, RBL) likewise
//   { epf_text }                    the EPFO WhatsApp bot's "Your EPF Balance" reply (one or several, or a
//                                   pasted chat), forwarded to the Kosh WhatsApp bot (api/ingest/statement.py, lib/epf.js)
//   { ask_text }                    a question sent to the Kosh WhatsApp bot; answered as { message } (lib/bot.js)
// The same reply sent as { sms_text } is read as your EPF balance too, not as a bank transaction.
// The newest 3000 transactions are kept.
export default async function handler(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ error: 'Method not allowed' });
  if (!constantTimeEqual(request.headers['x-ingest-token'], process.env.INGEST_TOKEN)) return response.status(401).json({ error: 'Unauthorised' });

  try {
    if (request.body?.ask_text !== undefined) {
      const text = String(request.body.ask_text);
      if (!text.trim() || text.length > 2000) throw new Error('Ask a question about your money.');
      // Writing to the bot opens WhatsApp's 24-hour window, so alerts that were waiting go out with the reply.
      await noteInbound().catch(() => {});
      const waiting = await takePending().catch(() => []);
      return response.status(200).json({ ok: true, message: [...waiting, await answerText(text)].join('\n\n').slice(0, 4000) });
    }
    if (request.body?.epf_text !== undefined) {
      const text = String(request.body.epf_text);
      if (text.length < 20 || text.length > 100000) throw new Error('Invalid message size.');
      return epfReply(response, await ingestEpf(text, { source: 'whatsapp' }));
    }
    const email = request.body?.email_text;
    let transaction;
    if (email !== undefined) {
      const text = String(email);
      if (text.length < 20 || text.length > 20000) throw new Error('Invalid email size.');
      const receivedAt = String(request.body?.received_at ?? new Date().toISOString());
      const statement = parseCardStatement(text, receivedAt);
      if (statement) {
        const added = Number((await redis(['HSETNX', 'dhan:card:statements', statement.id, JSON.stringify(statement)])).result) === 1;
        return response.status(added ? 201 : 200).json({ ok: true, statement: true, ...(added ? {} : { duplicate: true }) });
      }
      transaction = parseCardAlert(text, receivedAt);
    } else {
      const rawMessage = String(request.body?.sms_text ?? '');
      if (rawMessage.length < 20 || rawMessage.length > 1000) throw new Error('Invalid message size.');
      if (looksLikeEpf(rawMessage)) {
        const epf = await ingestEpf(rawMessage, { source: 'sms' });
        if (epf.found) return epfReply(response, epf);
      }
      try {
        transaction = parseBankAlert(rawMessage);
      } catch (error) {
        // Wordings the parser doesn't know (or other banks) go to Gemini when a key is set; OTPs,
        // card SMS and anything without an amount are still turned away.
        if (!/^(?:Unrecognised transaction alert|Not a supported bank message)/.test(error.message)) throw error;
        transaction = await readWithAi(rawMessage);
      }
    }
    // The alert is claimed in one step (SET NX): looking first and marking it afterwards let the same
    // SMS, sent twice at the same moment by the Shortcut, through both times.
    // Card emails can be re-sent from the Gmail script months later, so they are remembered longer.
    const seenKey = `dhan:seen:${transaction.id}`;
    const claimed = (await redis(['SET', seenKey, '1', 'NX', 'EX', String(transaction.card ? 34560000 : 7776000)])).result === 'OK';
    if (!claimed) {
      if (transaction.card && Number.isFinite(transaction.availableLimitPaise)) await fillLimits(transaction);
      return response.status(200).json({ ok: true, duplicate: true });
    }

    // The same payment added by hand earlier gives way to this alert, so it isn't counted twice.
    await absorbManual(transaction).catch((error) => console.error('Merging a hand-added payment failed:', error.message));
    try {
      await redis(['LPUSH', 'dhan:transactions', JSON.stringify(transaction)]);
    } catch (error) {
      // Not stored after all: let go of the claim so the alert is accepted when it is sent again.
      await redis(['DEL', seenKey]).catch(() => {});
      throw error;
    }
    await redis(['LTRIM', 'dhan:transactions', '0', '2999']).catch(() => {});
    return response.status(201).json({ ok: true, transaction: { ...transaction, amountPaise: undefined, balancePaise: undefined } });
  } catch (error) {
    return response.status(422).json({ error: error.message || 'Message was not accepted.' });
  }
}
