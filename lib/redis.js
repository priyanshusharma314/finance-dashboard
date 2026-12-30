// Minimal Upstash REST client. Vercel's Upstash integration injects KV_REST_API_*;
// a direct Upstash setup uses UPSTASH_REDIS_REST_*.
export async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('Storage is not configured.');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error('Storage request failed.');
  return response.json();
}

// Every stored alert has its own id, so an id met a second time is the same alert stored twice
// (before api/ingest/sms.js claimed alerts in one step). It is read once.
export async function loadTransactions() {
  const rows = (await redis(['LRANGE', 'dhan:transactions', '0', '2999'])).result ?? [];
  const seen = new Set();
  return rows.flatMap((row) => {
    try {
      const transaction = JSON.parse(row);
      // A wallet top-up SMS that the AI reader once took for a bank account (lib/sms-ai.js now turns
      // these away): left out, so it is neither an account nor income.
      if (transaction?.source === 'ai-sms' && /wallet|fas\s?tag|gift\s?card/i.test(transaction.bank ?? '')) return [];
      if (transaction?.id) {
        if (seen.has(transaction.id)) return [];
        seen.add(transaction.id);
      }
      return [transaction];
    } catch { return []; }
  });
}
