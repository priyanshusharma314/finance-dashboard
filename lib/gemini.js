// One call to Gemini's free tier (Interactions API, nothing stored on Google's side) that returns
// JSON matching a schema. Never throws: { data } on success, { error, detail } otherwise, where
// error is 'off' (no key), 'key', 'limit', 'busy', 'reply' or 'request'.
// On the free tier Google may use what is sent to improve its products, so callers send as little
// as they can (see README).

const URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const geminiEnabled = () => Boolean(process.env.GEMINI_API_KEY);

// The text of a finished interaction: the model_output steps' text parts.
function outputText(body) {
  if (typeof body?.output_text === 'string') return body.output_text;
  return (body?.steps ?? [])
    .filter((step) => step?.type === 'model_output')
    .flatMap((step) => step.content ?? [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

export async function askGemini({ system, input, schema, maxTokens = 4000, thinking = 'low', timeoutMs = 30_000 }) {
  if (!geminiEnabled()) return { error: 'off', detail: 'GEMINI_API_KEY is not set' };
  let body;
  try {
    const response = await fetch(URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Api-Revision': '2026-05-20' },
      body: JSON.stringify({
        model: GEMINI_MODEL,
        system_instruction: system,
        input,
        response_format: { type: 'text', mime_type: 'application/json', schema },
        generation_config: { thinking_level: thinking, max_output_tokens: maxTokens },
        store: false
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      // Gemini's error status and message describe the request (quota, a bad field), not what was sent.
      let error = {};
      try { error = (await response.json())?.error ?? {}; } catch { /* not JSON */ }
      const s = response.status;
      return {
        error: s === 401 || s === 403 ? 'key' : s === 429 ? 'limit' : s >= 500 ? 'busy' : 'request',
        detail: `${s} ${error.status ?? ''} ${String(error.message ?? '').slice(0, 300)}`.trim()
      };
    }
    body = await response.json();
  } catch (error) {
    return { error: 'busy', detail: error?.name ?? 'error' };
  }
  if (body?.status && body.status !== 'completed') return { error: 'reply', detail: `status ${String(body.status)}` };
  try {
    return { data: JSON.parse(outputText(body)) };
  } catch {
    return { error: 'reply', detail: 'reply was not JSON' };
  }
}
