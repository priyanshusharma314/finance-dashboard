// Annualised return of dated cash flows (XIRR). Money paid in is negative, money out (or the value
// today) positive. Dates are YYYY-MM-DD. Returns a ratio (0.12 = 12% a year) or null when there is
// no answer, or when the money has been invested too briefly for a yearly rate to mean anything.
const DAY_MS = 864e5;
export const MIN_DAYS = 30;

const days = (from, to) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;

export function xirr(flows) {
  const list = flows.filter((f) => f && Number.isFinite(f.amount) && f.amount !== 0 && f.date);
  if (!list.some((f) => f.amount < 0) || !list.some((f) => f.amount > 0)) return null;
  const first = list.reduce((min, f) => (f.date < min ? f.date : min), list[0].date);
  const last = list.reduce((max, f) => (f.date > max ? f.date : max), list[0].date);
  if (days(first, last) < MIN_DAYS) return null;

  const terms = list.map((f) => ({ amount: f.amount, years: days(first, f.date) / 365 }));
  const npv = (rate) => terms.reduce((sum, t) => sum + t.amount / (1 + rate) ** t.years, 0);

  // NPV falls as the rate rises (outflows come first), so bisection on a bracketing range is safe.
  let low = -0.9999;
  let high = 1;
  while (npv(high) > 0 && high < 1e6) high *= 2;
  if (npv(low) < 0 || npv(high) > 0) return null;
  for (let i = 0; i < 200 && high - low > 1e-9; i += 1) {
    const mid = (low + high) / 2;
    if (npv(mid) > 0) low = mid; else high = mid;
  }
  return (low + high) / 2;
}
