// Small animation helpers. Everything settles instantly when the device asks for reduced motion.
// Sizes and positions go through the DOM (never inline style attributes) so the page CSP can forbid inline styles.
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
export const calm = () => reduced.matches;
export const EASE = 'cubic-bezier(.2, .8, .2, 1)';

// Count a figure from its last shown value (0 the first time) up to the new one.
const runs = new WeakMap();
export function countTo(el, value, format) {
  if (value === null || value === undefined) {
    runs.delete(el);
    el.textContent = '—';
    delete el.dataset.value;
    return;
  }
  const from = el.dataset.value === undefined ? 0 : Number(el.dataset.value);
  el.dataset.value = String(value);
  if (calm() || from === value) { runs.delete(el); el.textContent = format(value); return; }
  const run = {};
  runs.set(el, run);
  const start = performance.now();
  const duration = 1100;
  const step = (now) => {
    if (runs.get(el) !== run) return;
    const t = Math.min(1, (now - start) / duration);
    el.textContent = format(t === 1 ? value : Math.round(from + (value - from) * (1 - (1 - t) ** 4)));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Elements marked data-grow end at their final size: data-pct (+ data-dim, default width), data-dash (an SVG
// stroke-dasharray) or data-clip (revealed left to right). When animating, they start empty and grow once
// their container scrolls into view, each after its data-delay in ms.
function settle(el) {
  const d = el.dataset;
  if (d.pct !== undefined) el.style[d.dim || 'width'] = `${d.pct}%`;
  if (d.dash !== undefined) el.style.strokeDasharray = d.dash;
  if (d.clip !== undefined) el.style.clipPath = 'inset(0 0 0 0)';
}
function start(el) {
  const d = el.dataset;
  if (d.pct !== undefined) el.style[d.dim || 'width'] = '0%';
  if (d.dash !== undefined) el.style.strokeDasharray = '0 100';
  if (d.clip !== undefined) el.style.clipPath = 'inset(0 100% 0 0)';
}
const watcher = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      watcher.unobserve(entry.target);
      entry.target.querySelectorAll('[data-grow]').forEach((el) => {
        el.style.transitionDelay = `${el.dataset.delay ?? 0}ms`;
        settle(el);
      });
    }
  }, { threshold: 0.2 })
  : null;
export function grow(root, animate) {
  const items = root.querySelectorAll('[data-grow]');
  if (!animate || calm() || !watcher) { items.forEach(settle); return; }
  items.forEach(start);
  watcher.observe(root);
}

// Rows rise into place one after another.
export function rise(container, animate, limit = 12) {
  if (!animate || calm() || !container.animate) return;
  [...container.children].slice(0, limit).forEach((el, i) => el.animate(
    [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
    { duration: 520, delay: 160 + i * 40, easing: EASE, fill: 'backwards' }
  ));
}

// Panels fade up in reading order (top to bottom, then left to right).
export function reveal(nodes) {
  if (calm()) return;
  [...nodes]
    .map((el) => ({ el, box: el.getBoundingClientRect() }))
    .sort((a, b) => Math.round(a.box.top / 40) - Math.round(b.box.top / 40) || a.box.left - b.box.left)
    .forEach(({ el }, i) => el.animate(
      [{ opacity: 0, transform: 'translateY(18px) scale(.985)' }, { opacity: 1, transform: 'none' }],
      { duration: 720, delay: i * 70, easing: EASE, fill: 'backwards' }
    ));
}

// A smooth line through the points that never overshoots between them (monotone cubic, Fritsch–Carlson).
const f = (n) => n.toFixed(2);
export function smoothPath(points) {
  const n = points.length;
  if (!n) return '';
  if (n === 1) return `M${f(points[0][0])},${f(points[0][1])}`;
  const dx = [];
  const slope = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = points[i + 1][0] - points[i][0];
    slope[i] = (points[i + 1][1] - points[i][1]) / dx[i];
  }
  const tangent = [slope[0]];
  for (let i = 1; i < n - 1; i += 1) {
    tangent[i] = slope[i - 1] * slope[i] <= 0 ? 0
      : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / slope[i - 1] + (dx[i] + 2 * dx[i - 1]) / slope[i]);
  }
  tangent[n - 1] = slope[n - 2];
  let d = `M${f(points[0][0])},${f(points[0][1])}`;
  for (let i = 0; i < n - 1; i += 1) {
    const h = dx[i] / 3;
    d += ` C${f(points[i][0] + h)},${f(points[i][1] + tangent[i] * h)} ${f(points[i + 1][0] - h)},${f(points[i + 1][1] - tangent[i + 1] * h)} ${f(points[i + 1][0])},${f(points[i + 1][1])}`;
  }
  return d;
}
