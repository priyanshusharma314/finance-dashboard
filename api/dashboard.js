import { isAuthenticated } from '../lib/auth.js';
import { loadTransactions } from '../lib/redis.js';
import { summarise } from '../lib/summary.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'GET') return response.status(405).json({ error: 'Method not allowed' });
  if (!isAuthenticated(request)) return response.status(401).json({ error: 'Sign in required' });

  try {
    return response.status(200).json(summarise(await loadTransactions()));
  } catch {
    return response.status(500).json({ error: 'Could not load your data.' });
  }
}
