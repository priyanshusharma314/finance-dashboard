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

export async function loadTransactions() {
  const rows = (await redis(['LRANGE', 'dhan:transactions', '0', '2999'])).result ?? [];
  return rows.flatMap((row) => {
    try { return [JSON.parse(row)]; } catch { return []; }
  });
}
