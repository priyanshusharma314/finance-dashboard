// Savings goals: how far along each one is. Shared by the dashboard (src/main.js) and the bot
// (lib/bot.js), so it must not import anything server-only. Storage is in lib/wealth.js.
//
// A goal is { id, name, targetPaise, by (YYYY-MM-DD or null), track, savedPaise, createdOn }.
// `track` says where its progress comes from:
//   manual       the amount you say you have set aside (savedPaise), topped up by hand
//   bank         your bank balances
//   investments  your funds and stocks
//   networth     your whole net worth
// The last three follow the figures Kosh already has. They read the same money, so two goals
// tracked by the bank balance each count all of it.
export const GOAL_TRACKS = ['manual', 'bank', 'investments', 'networth'];
export const GOAL_TRACK_LABEL = { manual: 'Set aside by you', bank: 'Bank balance', investments: 'Investments', networth: 'Net worth' };

const DAY = 864e5;
const istToday = (now) => new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const dayMs = (date) => Date.parse(`${date}T00:00:00Z`);

// Whole calendar months from today to the target date, counting a part month as one: a goal due on
// the 20th of next month still has two salaries to draw on. At least 1 while the date is ahead.
export function monthsUntil(today, by) {
  if (!by || by <= today) return 0;
  const months = (Number(by.slice(0, 4)) - Number(today.slice(0, 4))) * 12 + Number(by.slice(5, 7)) - Number(today.slice(5, 7));
  return Math.max(1, months + (Number(by.slice(8)) > Number(today.slice(8)) ? 1 : 0));
}

// `worth` is netWorthOf(summary, investments) and `investmentsKnown` says whether the holdings have
// loaded: until they have, a goal tracked by investments or net worth has no figure yet.
export function goalStatus(goal, worth, { investmentsKnown = true, now = new Date() } = {}) {
  const today = istToday(now);
  const track = GOAL_TRACKS.includes(goal.track) ? goal.track : 'manual';
  const current = track === 'manual' ? goal.savedPaise ?? 0
    : track === 'bank' ? worth?.assets?.bank ?? null
      : !investmentsKnown ? null
        : track === 'investments' ? worth?.assets?.investments ?? null
          : worth?.totalPaise ?? null;
  const known = Number.isFinite(current);
  const leftPaise = known ? Math.max(0, goal.targetPaise - current) : null;
  const reached = known && current >= goal.targetPaise;
  const by = goal.by ?? null;
  const monthsLeft = by ? monthsUntil(today, by) : null;
  return {
    id: goal.id,
    name: goal.name,
    track,
    targetPaise: goal.targetPaise,
    savedPaise: track === 'manual' ? goal.savedPaise ?? 0 : null, // as entered, for editing
    currentPaise: known ? current : null,
    // Shown progress stays within 0–100 even when the figure is below zero or past the target.
    pct: known ? Math.max(0, Math.min(100, Math.floor((current / goal.targetPaise) * 100))) : null,
    leftPaise,
    reached,
    by,
    daysLeft: by ? Math.round((dayMs(by) - dayMs(today)) / DAY) : null,
    monthsLeft,
    overdue: Boolean(by) && by < today && known && !reached,
    // What it needs each month from here to get there by the date.
    perMonthPaise: by && known && !reached && monthsLeft > 0 ? Math.ceil(leftPaise / monthsLeft) : null
  };
}

// Goals still being worked on first (nearest date first, undated last), then the ones reached.
export function goalsOf(goals, worth, options = {}) {
  return (goals ?? []).map((g) => goalStatus(g, worth, options)).sort((a, b) =>
    Number(a.reached) - Number(b.reached) || (a.by ?? '9999').localeCompare(b.by ?? '9999') || a.name.localeCompare(b.name));
}
