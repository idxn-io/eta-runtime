/**
 * src/scheduler/__tests__/schedule-parser.test.ts
 *
 * Tests for the native cron expression parser.
 */

import { describe, it, expect } from 'vitest';
import { nextOccurrence, validateCronExpr } from '../schedule-parser.js';

// Helper: create a date at a specific time in America/New_York
// We use UTC times that correspond to known ET times.
// 2024-01-15 is a Monday in ET.
const JAN_15_2024_MIDNIGHT_ET = new Date('2024-01-15T05:00:00.000Z'); // midnight ET = 05:00 UTC in EST

describe('validateCronExpr', () => {
  it('accepts valid expressions', () => {
    expect(validateCronExpr('* * * * *')).toBeNull();
    expect(validateCronExpr('0 9 * * 1-5')).toBeNull();
    expect(validateCronExpr('*/15 * * * *')).toBeNull();
    expect(validateCronExpr('0 0 1 1 *')).toBeNull();
    expect(validateCronExpr('30 8 * * 1,3,5')).toBeNull();
  });

  it('rejects expressions with wrong field count', () => {
    expect(validateCronExpr('* * * *')).not.toBeNull();
    expect(validateCronExpr('* * * * * *')).not.toBeNull();
    expect(validateCronExpr('')).not.toBeNull();
  });

  it('rejects invalid values', () => {
    expect(validateCronExpr('60 * * * *')).not.toBeNull(); // minute out of range
    expect(validateCronExpr('abc * * * *')).not.toBeNull(); // non-numeric
  });
});

describe('nextOccurrence', () => {
  const TZ = 'America/New_York';

  it('fires every minute for * * * * *', () => {
    // Any minute, should fire 1 minute after the reference point
    const after = new Date('2024-01-15T10:00:00.000Z'); // 5am ET
    const next = nextOccurrence('* * * * *', after, TZ);
    // Should be exactly 1 minute later
    expect(next.getTime()).toBe(after.getTime() + 60_000);
  });

  it('fires at 9:00 AM on weekdays — 0 9 * * 1-5', () => {
    // Start on a Monday at 8:50am ET (13:50 UTC in EST)
    const after = new Date('2024-01-15T13:50:00.000Z'); // Monday 8:50am ET
    const next = nextOccurrence('0 9 * * 1-5', after, TZ);

    // Should fire at 9:00am ET on the same day
    const nextInET = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).format(next);
    expect(nextInET).toBe('09:00');
  });

  it('fires every 15 minutes — */15 * * * *', () => {
    // After 1:00, next should be 1:15
    const after = new Date('2024-01-15T06:00:00.000Z'); // 1:00am ET
    const next = nextOccurrence('*/15 * * * *', after, TZ);
    expect(next.getTime()).toBe(after.getTime() + 15 * 60_000);
  });

  it('wraps to next day when no match today', () => {
    // After 23:59 on Monday, a 0 9 * * 1-5 job should fire Tuesday at 9am
    const after = new Date('2024-01-15T23:59:00.000Z'); // near end of Monday ET (this is actually Tuesday in ET since EST is UTC-5, so 23:59 UTC = 18:59 ET)
    // Let's use a clearer example: Monday at 9:01pm ET (02:01 UTC next day)
    const afterMonday9pm = new Date('2024-01-16T02:01:00.000Z'); // Mon 9:01pm ET
    const next = nextOccurrence('0 9 * * 1-5', afterMonday9pm, TZ);

    // Should fire Tuesday 9am ET
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      weekday: 'long',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).format(next);
    expect(parts).toContain('Tuesday');
    expect(parts).toContain('09:00');
  });

  it('handles first day of month — 0 0 1 * *', () => {
    // Start mid-January, next should be Feb 1
    const after = new Date('2024-01-15T10:00:00.000Z');
    const next = nextOccurrence('0 0 1 * *', after, TZ);

    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      month: 'numeric',
      day: 'numeric',
    }).format(next);
    // Feb 1 = 2/1
    expect(parts).toBe('2/1');
  });

  it('handles comma lists in DOW — 1,3,5 for Mon/Wed/Fri', () => {
    // Monday Jan 15 2024
    const after = new Date('2024-01-15T14:01:00.000Z'); // Mon 9:01am ET
    const next = nextOccurrence('0 9 * * 1,3,5', after, TZ);

    // Next should be Wednesday Jan 17 at 9am
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      weekday: 'long',
      month: 'numeric',
      day: 'numeric',
    }).format(next);
    expect(parts).toContain('Wednesday');
  });

  it('handles step ranges — */5 * * * * fires every 5 minutes', () => {
    const after = new Date('2024-01-15T14:03:00.000Z'); // 9:03am ET
    const next = nextOccurrence('*/5 * * * *', after, TZ);

    // Next should be at :05
    const minute = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      minute: 'numeric',
    }).format(next);
    expect(minute).toBe('5');
  });

  it('throws for impossible expression near search limit', { timeout: 30_000 }, () => {
    // day 31 of February — impossible. The parser exhausts MAX_ITERATIONS and throws.
    // This test is slow by design — it verifies the safety bound is actually enforced.
    expect(() => {
      nextOccurrence('0 0 31 2 *', new Date(), TZ);
    }).toThrow(/no occurrence found within/);
  });
});
