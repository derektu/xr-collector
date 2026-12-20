// Broken, local calendar and clock formatting drop leading zeros or misclassify dates across midnight.
import { describe, expect, it } from 'vitest';
import { localClock, localDate, localDateTime, localMonthDay, pad2, sameLocalDay } from '../../../src/shared/lib/date-format.js';

describe('date-format', () => {
  it('formats local date and clock components with two-digit padding', () => {
    const sample = new Date(2026, 2, 5, 7, 9, 4);
    expect(pad2(4)).toBe('04');
    expect(pad2(12)).toBe('12');
    expect(localDate(sample)).toBe('2026-03-05');
    expect(localMonthDay(sample)).toBe('03-05');
    expect(localClock(sample)).toBe('07:09');
    expect(localDateTime(sample)).toBe('2026-03-05 07:09');
  });

  it('compares local calendar days accurately', () => {
    expect(sameLocalDay(new Date(2026, 5, 10, 0, 1), new Date(2026, 5, 10, 23, 59))).toBe(true);
    expect(sameLocalDay(new Date(2026, 5, 10, 23, 59), new Date(2026, 5, 11, 0, 1))).toBe(false);
  });
});
