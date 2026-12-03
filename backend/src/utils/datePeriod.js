/**
 * datePeriod.js
 * Turns a described period into a concrete date range.
 *
 * The description may come from an LLM reading someone's message, so the
 * arithmetic deliberately happens here and not there: month lengths, year
 * boundaries and "today" in the reader's timezone are exactly what a language
 * model gets wrong, and a silently wrong range looks like missing data.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the viewer's today. tzOffset is Date.getTimezoneOffset() (IST = -330). */
function startOfToday(now = new Date(), tzOffset = null) {
  if (tzOffset === null || tzOffset === undefined || tzOffset === '') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  const offsetMs = Number(tzOffset) * 60 * 1000;
  const local = new Date(now.getTime() - offsetMs);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) + offsetMs);
}

const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);
const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, d.getDate());

/**
 * resolvePeriod(period, { now, tzOffset }) → { from, to } | null
 *
 * `to` is always exclusive and the caller compares with `lt`, so the last day
 * of a range is included rather than silently dropped.
 *
 *   { type: 'today' }
 *   { type: 'yesterday' }
 *   { type: 'last_n', n: 6, unit: 'day' | 'week' | 'month' | 'year' }
 *   { type: 'this', unit: 'week' | 'month' | 'quarter' | 'year' }
 *   { type: 'last', unit: 'week' | 'month' | 'quarter' | 'year' }
 *   { type: 'calendar_month', year: 2026, month: 8 }
 *   { type: 'calendar_year', year: 2026 }
 *   { type: 'explicit', from: '2026-07-01', to: '2026-09-15' }   // both inclusive
 */
function resolvePeriod(period, { now = new Date(), tzOffset = null } = {}) {
  if (!period || !period.type) return null;
  const today = startOfToday(now, tzOffset);
  const quarterStart = (d, shift = 0) =>
    new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3 + shift * 3, 1);

  switch (period.type) {
    case 'today':
      return { from: today, to: addDays(today, 1) };

    case 'yesterday':
      return { from: addDays(today, -1), to: today };

    case 'tomorrow':
      return { from: addDays(today, 1), to: addDays(today, 2) };

    case 'next_n': {
      const n = Math.max(1, Number(period.n) || 1);
      const to = period.unit === 'day' ? addDays(today, n + 1)
        : period.unit === 'week' ? addDays(today, 7 * n + 1)
        : period.unit === 'year' ? addMonths(today, 12 * n)
        : addMonths(today, n);
      return { from: today, to };
    }

    case 'next': {
      if (period.unit === 'week') {
        const thisWeek = addDays(today, -today.getDay());
        return { from: addDays(thisWeek, 7), to: addDays(thisWeek, 14) };
      }
      if (period.unit === 'year') {
        return { from: new Date(today.getFullYear() + 1, 0, 1), to: new Date(today.getFullYear() + 2, 0, 1) };
      }
      const start = new Date(today.getFullYear(), today.getMonth() + 1, 1);
      return { from: start, to: addMonths(start, 1) };
    }

    case 'last_n': {
      const n = Math.max(1, Number(period.n) || 1);
      const from = period.unit === 'day' ? addDays(today, -n)
        : period.unit === 'week' ? addDays(today, -7 * n)
        : period.unit === 'year' ? addMonths(today, -12 * n)
        : addMonths(today, -n);                       // month
      return { from, to: addDays(today, 1) };
    }

    case 'this': {
      if (period.unit === 'week') {
        return { from: addDays(today, -today.getDay()), to: addDays(today, 1) };
      }
      if (period.unit === 'year') {
        return { from: new Date(today.getFullYear(), 0, 1), to: addDays(today, 1) };
      }
      if (period.unit === 'quarter') {
        return { from: quarterStart(today), to: addDays(today, 1) };
      }
      return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: addDays(today, 1) };
    }

    case 'last': {
      if (period.unit === 'week') {
        const thisWeek = addDays(today, -today.getDay());
        return { from: addDays(thisWeek, -7), to: thisWeek };
      }
      if (period.unit === 'year') {
        return { from: new Date(today.getFullYear() - 1, 0, 1), to: new Date(today.getFullYear(), 0, 1) };
      }
      if (period.unit === 'quarter') {
        return { from: quarterStart(today, -1), to: quarterStart(today) };
      }
      const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      return { from: start, to: new Date(today.getFullYear(), today.getMonth(), 1) };
    }

    case 'calendar_month': {
      const start = new Date(Number(period.year), Number(period.month) - 1, 1);
      if (isNaN(start.getTime())) return null;
      return { from: start, to: addMonths(start, 1) };
    }

    case 'calendar_year': {
      const y = Number(period.year);
      if (!y) return null;
      return { from: new Date(y, 0, 1), to: new Date(y + 1, 0, 1) };
    }

    case 'explicit': {
      const from = period.from ? new Date(period.from) : null;
      const to = period.to ? addDays(new Date(period.to), 1) : null;   // inclusive end
      if ((from && isNaN(from.getTime())) || (to && isNaN(to.getTime()))) return null;
      if (!from && !to) return null;
      return { from, to };
    }

    default:
      return null;
  }
}

/** "1–30 Nov 2026" — for telling the user what was actually counted. */
function describeRange({ from, to }) {
  const d = (x) => x.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  if (from && to) {
    const lastDay = new Date(to.getTime() - DAY_MS);
    return from.getTime() === lastDay.getTime() ? d(from) : `${d(from)} – ${d(lastDay)}`;
  }
  if (from) return `since ${d(from)}`;
  return `up to ${d(new Date(to.getTime() - DAY_MS))}`;
}

module.exports = { resolvePeriod, describeRange, startOfToday };
