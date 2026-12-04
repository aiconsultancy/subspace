/**
 * Excel's date serials: days since the start of its date system, with the
 * time of day as the fraction.
 *
 * - The 1900 system (the default) counts 1 January 1900 as day 1 and, as
 *   Lotus 1-2-3 did, treats 1900 as a leap year: day 60 is the 29 February
 *   1900 that never was, and day 0 shows as 0 January 1900. Days before
 *   March 1900 are therefore one day off the real calendar, weekdays too.
 * - The 1904 system (`date1904` in the workbook) counts 1 January 1904 as
 *   day 0.
 */

/** 31 December 9999, the last date Excel shows. */
export const MAX_DATE_SERIAL = 2_958_465;

const DAY_MS = 86_400_000;

/** The fictitious 29 February 1900. */
const LEAP_DAY_SERIAL = 60;

/** Weekday of serial 0, counting Sunday as 0: Excel calls 1 January 1900 a Sunday. */
const WEEKDAY_OFFSET_1900 = 6;

/** 1 January 1904 was a Friday. */
const WEEKDAY_OFFSET_1904 = 5;
const DAYS_PER_WEEK = 7;

/** A calendar day; `weekday` counts Sunday as 0. */
export interface CalendarDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
}

/** The calendar day of a whole serial day (zero or more). */
export function serialToCalendar(days: number, date1904: boolean): CalendarDay {
  const weekday =
    (days + (date1904 ? WEEKDAY_OFFSET_1904 : WEEKDAY_OFFSET_1900)) %
    DAYS_PER_WEEK;

  if (!date1904 && days === 0) return { year: 1900, month: 1, day: 0, weekday };

  if (!date1904 && days === LEAP_DAY_SERIAL)
    return { year: 1900, month: 2, day: 29, weekday };

  let start = Date.UTC(1904, 0, 1);

  if (!date1904)
    start =
      days < LEAP_DAY_SERIAL ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);

  const date = new Date(start + days * DAY_MS);

  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    weekday,
  };
}

/**
 * The serial of an ISO 8601 date or date and time (cells of type `d`), or
 * `null` when it does not parse. A time without a zone is read as written,
 * not in the reader's zone.
 */
export function isoToSerial(iso: string, date1904: boolean): number | null {
  const text = iso.trim();

  const zoneless =
    text.includes("T") && !/(?:[Zz]|[+-]\d{2}:?\d{2})$/u.test(text);

  const time = Date.parse(zoneless ? `${text}Z` : text);

  if (Number.isNaN(time)) return null;

  if (date1904) return (time - Date.UTC(1904, 0, 1)) / DAY_MS;

  // Only March 1900 onwards counts the fictitious leap day.
  const start =
    time < Date.UTC(1900, 2, 1)
      ? Date.UTC(1899, 11, 31)
      : Date.UTC(1899, 11, 30);

  return (time - start) / DAY_MS;
}
