/**
 * src/scheduler/schedule-parser.ts
 *
 * Native cron expression parser for standard 5-field cron syntax:
 *   minute  hour  day-of-month  month  day-of-week
 *   (0-59)  (0-23)  (1-31)     (1-12)   (0-6, 0=Sun)
 *
 * Supported field syntax:
 *   *           → every value
 *   n           → specific value
 *   n-m         → inclusive range
 *   *\/n        → step over full range (every n)
 *   n-m/n       → step over range
 *   a,b,c       → list (each element can be a range or step)
 *
 * Timezone support:
 *   Uses Intl.DateTimeFormat to convert UTC timestamps to wall-clock time
 *   in the target timezone before checking field values.
 *   Default timezone: America/New_York
 *
 * Algorithm:
 *   Starting from `after + 1 minute`, iterate minute-by-minute until all
 *   5 fields match. Max 10080 iterations (1 week) to prevent infinite loops
 *   for impossible expressions.
 *
 * Design:
 *   - Pure functions, no side effects
 *   - Exported as nextOccurrence() — the single entry point for the scheduler
 */

// ─── Constants ─────────────────────────────────────────────────────────────────

const DEFAULT_TZ = 'America/New_York';
const MS_PER_MINUTE = 60_000;
/**
 * 31 days in minutes — covers all realistic cron expressions including monthly
 * jobs (e.g. "0 0 31 * *" — find next 31st, at most 31 days away).
 * Expressions that never occur (e.g. Feb 31) exhaust this limit and throw.
 * This makes the "impossible" test intentionally slow (~4s) — see test comments.
 */
const MAX_ITERATIONS = 44_640; // 31 * 24 * 60

// ─── Field Bounds ─────────────────────────────────────────────────────────────

interface FieldBounds {
  min: number;
  max: number;
}

const FIELD_BOUNDS: [FieldBounds, FieldBounds, FieldBounds, FieldBounds, FieldBounds] = [
  { min: 0, max: 59 }, // minute
  { min: 0, max: 23 }, // hour
  { min: 1, max: 31 }, // day-of-month
  { min: 1, max: 12 }, // month
  { min: 0, max: 6 },  // day-of-week
];

// ─── Field Parsing ─────────────────────────────────────────────────────────────

/**
 * Expand a single cron field expression into the set of matching integers.
 * Handles: *, n, n-m, *\/step, n-m/step, and comma-separated lists.
 */
function expandField(expr: string, bounds: FieldBounds): Set<number> {
  const result = new Set<number>();

  // Comma-separated list — expand each part and union
  if (expr.includes(',')) {
    for (const part of expr.split(',')) {
      for (const v of expandField(part.trim(), bounds)) {
        result.add(v);
      }
    }
    return result;
  }

  // Step: */step or start-end/step
  if (expr.includes('/')) {
    const [rangePart, stepStr] = expr.split('/', 2) as [string, string];
    const step = parseInt(stepStr, 10);
    if (isNaN(step) || step <= 0) {
      throw new Error(`Invalid cron step in '${expr}'`);
    }
    let rangeMin = bounds.min;
    let rangeMax = bounds.max;

    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [lo, hi] = rangePart.split('-', 2).map(Number);
        if (isNaN(lo!) || isNaN(hi!)) throw new Error(`Invalid cron range in '${expr}'`);
        rangeMin = lo!;
        rangeMax = hi!;
      } else {
        rangeMin = parseInt(rangePart, 10);
        if (isNaN(rangeMin)) throw new Error(`Invalid cron value in '${expr}'`);
        rangeMax = bounds.max;
      }
    }

    for (let v = rangeMin; v <= rangeMax; v += step) {
      if (v >= bounds.min && v <= bounds.max) {
        result.add(v);
      }
    }
    return result;
  }

  // Wildcard — all values
  if (expr === '*') {
    for (let v = bounds.min; v <= bounds.max; v++) {
      result.add(v);
    }
    return result;
  }

  // Range: n-m
  if (expr.includes('-')) {
    const [lo, hi] = expr.split('-', 2).map(Number);
    if (isNaN(lo!) || isNaN(hi!)) throw new Error(`Invalid cron range in '${expr}'`);
    for (let v = lo!; v <= hi!; v++) {
      if (v >= bounds.min && v <= bounds.max) {
        result.add(v);
      }
    }
    return result;
  }

  // Specific value
  const n = parseInt(expr, 10);
  if (isNaN(n)) throw new Error(`Invalid cron value: '${expr}'`);
  if (n < bounds.min || n > bounds.max) {
    throw new Error(`Cron value ${n} out of bounds [${bounds.min}-${bounds.max}] in '${expr}'`);
  }
  result.add(n);
  return result;
}

/**
 * Parse a 5-field cron expression into 5 Sets of matching values.
 * Returns [minutes, hours, doms, months, dows].
 */
function parseCronExpr(
  expr: string,
): [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>] {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression '${expr}': expected 5 fields, got ${fields.length}`,
    );
  }

  return [
    expandField(fields[0]!, FIELD_BOUNDS[0]),
    expandField(fields[1]!, FIELD_BOUNDS[1]),
    expandField(fields[2]!, FIELD_BOUNDS[2]),
    expandField(fields[3]!, FIELD_BOUNDS[3]),
    expandField(fields[4]!, FIELD_BOUNDS[4]),
  ];
}

// ─── Timezone Helpers ─────────────────────────────────────────────────────────

interface TimeParts {
  minute: number;  // 0-59
  hour: number;    // 0-23
  dom: number;     // 1-31
  month: number;   // 1-12
  dow: number;     // 0-6 (0=Sunday)
}

/** Cache formatters by timezone — creating them is expensive */
const fmtCache = new Map<string, Intl.DateTimeFormat>();

function getCachedFormatter(tz: string): Intl.DateTimeFormat {
  const cached = fmtCache.get(tz);
  if (cached !== undefined) return cached;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
    weekday: 'narrow',
  });
  fmtCache.set(tz, fmt);
  return fmt;
}

/**
 * Extract wall-clock time parts for a given Date in a specific timezone.
 * Uses a cached Intl.DateTimeFormat to handle DST and offset correctly.
 */
function getTimeParts(date: Date, tz: string): TimeParts {
  const fmt = getCachedFormatter(tz);

  const parts = fmt.formatToParts(date);
  const get = (type: string): number => {
    const found = parts.find((p) => p.type === type);
    // hour12: false can return 24 for midnight — normalize to 0
    const val = parseInt(found?.value ?? '0', 10);
    return type === 'hour' ? val % 24 : val;
  };

  const year = get('year');
  const month = get('month');
  const dom = get('day');
  const hour = get('hour');
  const minute = get('minute');

  // Compute DOW from the calendar date (same DOW regardless of timezone)
  // Date.UTC at noon ensures the date stays on the right calendar day
  const dowDate = new Date(Date.UTC(year, month - 1, dom, 12, 0, 0));
  const dow = dowDate.getUTCDay(); // 0=Sunday

  return { minute, hour, dom, month, dow };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Calculate the next occurrence of a cron expression after a given date.
 *
 * @param expr   Standard 5-field cron expression
 * @param after  Reference point — find the first occurrence strictly after this
 * @param tz     Timezone for interpreting the expression (default: America/New_York)
 * @returns      The next Date when the expression fires
 * @throws       If the expression is invalid or no occurrence found within 1 week
 */
export function nextOccurrence(expr: string, after: Date, tz: string = DEFAULT_TZ): Date {
  const [minutes, hours, doms, months, dows] = parseCronExpr(expr);

  // Start at the next whole minute after `after`
  const startMs = Math.floor(after.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE + MS_PER_MINUTE;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const candidate = new Date(startMs + i * MS_PER_MINUTE);
    const parts = getTimeParts(candidate, tz);

    if (
      minutes.has(parts.minute) &&
      hours.has(parts.hour) &&
      doms.has(parts.dom) &&
      months.has(parts.month) &&
      dows.has(parts.dow)
    ) {
      return candidate;
    }
  }

  throw new Error(
    `nextOccurrence: no occurrence found within ${MAX_ITERATIONS} minutes for '${expr}'`,
  );
}

/**
 * Validate a cron expression without calculating the next occurrence.
 * Returns null on success, error string on failure.
 */
export function validateCronExpr(expr: string): string | null {
  try {
    parseCronExpr(expr);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
