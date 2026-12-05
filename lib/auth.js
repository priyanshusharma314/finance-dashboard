import crypto from 'node:crypto';

// Single-user login: DASHBOARD_PASSWORD is checked once, then a signed, HttpOnly session cookie
// carries the login. Changing SESSION_SECRET in Vercel signs every device out.

const COOKIE = 'dhan_session';
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 12;
const MIN_SECRET_LENGTH = 32;

export function authConfigError() {
  if ((process.env.DASHBOARD_PASSWORD ?? '').length < MIN_PASSWORD_LENGTH) return `DASHBOARD_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if ((process.env.SESSION_SECRET ?? '').length < MIN_SECRET_LENGTH) return `SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`;
  return null;
}

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest();
const sign = (value) => crypto.createHmac('sha256', process.env.SESSION_SECRET).update(value).digest('base64url');

function safeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function passwordMatches(candidate) {
  // Hashing first makes the comparison constant-time regardless of length.
  return crypto.timingSafeEqual(sha256(candidate), sha256(process.env.DASHBOARD_PASSWORD));
}

export function sessionCookie(now = Date.now()) {
  const expires = String(now + MAX_AGE_SECONDS * 1000);
  return `${COOKIE}=${expires}.${sign(expires)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${MAX_AGE_SECONDS}`;
}

export const clearedSessionCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

export function isAuthenticated(request, now = Date.now()) {
  if (authConfigError()) return false;
  const cookies = String(request.headers.cookie ?? '').split(';').map((part) => part.trim());
  const value = cookies.find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [expires, signature] = (value ?? '').split('.');
  if (!expires || !signature || !/^\d+$/.test(expires)) return false;
  return Number(expires) > now && safeEqual(signature, sign(expires));
}

export function clientIp(request) {
  return String(request.headers['x-real-ip'] ?? request.headers['x-forwarded-for'] ?? 'unknown').split(',')[0].trim();
}
