import { MAX_DATE_SERIAL, serialToCalendar } from "./serial-date.ts";

import type { CalendarDay } from "./serial-date.ts";
import type { FormatToken } from "./format-code.ts";

/**
 * Shows a date serial through a section's date and time codes: years
 * (`yy`, `yyyy`), months (`m` to `mmmmm`), days (`d` to `dddd`), hours,
 * minutes and seconds, fractions of a second (`ss.00`), `AM/PM` and `A/P`,
 * and elapsed time (`[h]`, `[mm]`, `[ss]`). `m` and `mm` are minutes
 * straight after hours or before seconds, and months otherwise. Names are
 * English.
 */

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_MINUTE = 60;
const MAX_SECOND_PLACES = 3;
const HOURS_ON_CLOCK = 12;
const NOON = 12;
const SHORT_NAME = 3;
const FULL_NAME = 4;
const INITIAL = 5;

interface Moment extends CalendarDay {
  readonly hours: number;
  readonly minutes: number;
  readonly seconds: number;
  /** The shown fraction of a second, as digits. */
  readonly fraction: string;
  /** Seconds since the serial's start, for elapsed time. */
  readonly totalSeconds: number;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

function codeAt(tokens: readonly FormatToken[], index: number): string {
  const token = tokens[index];

  return token?.kind === "date" ? token.code : "";
}

/** A serial as calendar and clock, rounded to the fractions of a second shown. */
function momentOf(serial: number, date1904: boolean, places: number): Moment {
  const scale = 10 ** places;
  const units = Math.round(serial * SECONDS_PER_DAY * scale);
  const days = Math.floor(units / (SECONDS_PER_DAY * scale));
  const within = units - days * SECONDS_PER_DAY * scale;
  const secondOfDay = Math.floor(within / scale);

  return {
    ...serialToCalendar(days, date1904),
    hours: Math.floor(secondOfDay / SECONDS_PER_HOUR),
    minutes: Math.floor((secondOfDay % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE),
    seconds: secondOfDay % SECONDS_PER_MINUTE,
    fraction: String(within % scale).padStart(places, "0"),
    totalSeconds: units / scale,
  };
}

function monthText(code: string, month: number): string {
  const name = MONTHS[month - 1] ?? "";

  if (code.length === 1) return String(month);

  if (code.length === 2) return pad(month);

  if (code.length === SHORT_NAME) return name.slice(0, SHORT_NAME);

  return code.length === INITIAL ? name.slice(0, 1) : name;
}

function dayText(code: string, moment: Moment): string {
  const name = WEEKDAYS[moment.weekday] ?? "";

  if (code.length === 1) return String(moment.day);

  if (code.length === 2) return pad(moment.day);

  return code.length === SHORT_NAME ? name.slice(0, SHORT_NAME) : name;
}

function meridiem(code: string, moment: Moment): string {
  const morning = moment.hours < NOON;
  const full = code.length > SHORT_NAME;
  const [before, after] = full ? ["AM", "PM"] : ["A", "P"];
  const text = morning ? before : after;

  return code === code.toLowerCase() ? text.toLowerCase() : text;
}

function elapsed(code: string, moment: Moment): string {
  const width = code.length - 2;
  const total = Math.floor(moment.totalSeconds);

  if (code.startsWith("[h"))
    return pad(Math.floor(total / SECONDS_PER_HOUR), width);

  if (code.startsWith("[m"))
    return pad(Math.floor(total / SECONDS_PER_MINUTE), width);

  return pad(total, width);
}

interface PieceContext {
  readonly moment: Moment;
  readonly twelveHour: boolean;
  /** `m`/`mm` here means minutes. */
  readonly minutes: boolean;
}

/** The text for one date code, or `null` when it is not one the formatter knows. */
function datePiece(code: string, context: PieceContext): string | null {
  const { moment } = context;

  const clockHours =
    moment.hours % HOURS_ON_CLOCK === 0
      ? HOURS_ON_CLOCK
      : moment.hours % HOURS_ON_CLOCK;

  const hours = context.twelveHour ? clockHours : moment.hours;
  const lower = code.toLowerCase();

  if (code.startsWith(".")) return `.${moment.fraction}`;

  if (lower === "am/pm" || lower === "a/p") return meridiem(code, moment);

  if (code.startsWith("[")) return elapsed(code, moment);

  switch (code[0]) {
    case "y": {
      return code.length <= 2 ? pad(moment.year % 100) : String(moment.year);
    }

    case "d": {
      return dayText(code, moment);
    }

    case "h": {
      return code.length === 1 ? String(hours) : pad(hours);
    }

    case "s": {
      return code.length === 1 ? String(moment.seconds) : pad(moment.seconds);
    }

    case "m": {
      if (context.minutes && code.length <= 2) {
        return code.length === 1 ? String(moment.minutes) : pad(moment.minutes);
      }

      return code.length > FULL_NAME + 1 ? null : monthText(code, moment.month);
    }

    default: {
      return null;
    }
  }
}

/** True when `m`/`mm` at `position` among the date tokens means minutes. */
function meansMinutes(
  tokens: readonly FormatToken[],
  dates: readonly number[],
  position: number,
): boolean {
  const before = codeAt(tokens, dates[position - 1] ?? -1);
  const after = codeAt(tokens, dates[position + 1] ?? -1);

  return /^\[?h/u.test(before) || /^\[?s/u.test(after);
}

const LITERAL_SYMBOLS: Readonly<Partial<Record<FormatToken["kind"], string>>> =
  {
    comma: ",",
    percent: "%",
    point: ".",
    slash: "/",
  };

/** Shows a non-negative serial through a date section, or `null` if unsupported. */
export function formatDate(
  serial: number,
  tokens: readonly FormatToken[],
  date1904: boolean,
): string | null {
  if (serial < 0 || serial >= MAX_DATE_SERIAL + 1) return null;

  const places = Math.min(
    MAX_SECOND_PLACES,
    Math.max(
      0,
      ...tokens.map((token) =>
        token.kind === "date" && token.code.startsWith(".")
          ? token.code.length - 1
          : 0,
      ),
    ),
  );

  const moment = momentOf(serial, date1904, places);

  const twelveHour = tokens.some(
    (token) => token.kind === "date" && /^a/iu.test(token.code),
  );

  const dates = tokens.flatMap((token, index) =>
    token.kind === "date" ? [index] : [],
  );

  const pieces: string[] = [];

  for (const [index, token] of tokens.entries()) {
    if (token.kind === "literal") {
      pieces.push(token.text);
      continue;
    }

    const symbol = LITERAL_SYMBOLS[token.kind];

    if (symbol !== undefined) {
      pieces.push(symbol);
      continue;
    }

    if (token.kind !== "date") return null;

    const piece = datePiece(token.code, {
      moment,
      twelveHour,
      minutes: meansMinutes(tokens, dates, dates.indexOf(index)),
    });

    if (piece === null) return null;

    pieces.push(piece);
  }

  return pieces.join("");
}
