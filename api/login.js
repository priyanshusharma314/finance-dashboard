import { authConfigError, clientIp, passwordMatches, sessionCookie } from '../lib/auth.js';
import { redis } from '../lib/redis.js';

// Brute-force limits: 5 wrong passwords per IP per 15 minutes, 30 overall per hour.
const LIMITS = [
  { key: (ip) => `dhan:login-fail:ip:${ip}`, max: 5, windowSeconds: 15 * 60 },
  { key: () => 'dhan:login-fail:all', max: 30, windowSeconds: 60 * 60 }
];

async function isLockedOut(ip) {
  const counts = await Promise.all(LIMITS.map((limit) => redis(['GET', limit.key(ip)])));
  return counts.some((count, i) => Number(count.result ?? 0) >= LIMITS[i].max);
}

async function recordFailure(ip) {
  await Promise.all(LIMITS.map(async (limit) => {
    const key = limit.key(ip);
    const { result } = await redis(['INCR', key]);
    if (result === 1) await redis(['EXPIRE', key, String(limit.windowSeconds)]);
  }));
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') return response.status(405).json({ error: 'Method not allowed' });
  const configError = authConfigError();
  if (configError) return response.status(503).json({ error: `Login is not set up: ${configError}` });

  try {
    const ip = clientIp(request);
    if (await isLockedOut(ip)) return response.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });

    const password = String(request.body?.password ?? '');
    if (!password || password.length > 256 || !passwordMatches(password)) {
      await recordFailure(ip);
      return response.status(401).json({ error: 'Wrong password.' });
    }

    await redis(['DEL', LIMITS[0].key(ip)]);
    response.setHeader('Set-Cookie', sessionCookie());
    return response.status(200).json({ ok: true });
  } catch {
    return response.status(500).json({ error: 'Login failed. Try again.' });
  }
}
