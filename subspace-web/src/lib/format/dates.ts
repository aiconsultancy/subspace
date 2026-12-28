/**
 * British English date formats in the viewer's time zone. Calendar dates
 * (`yyyy-MM-dd`) are read as local dates, so they never shift a day.
 */
export type DateStyle = "date" | "datetime" | "time" | "short";

/** What a missing or unreadable date shows. */
export const noDate = "—";

const calendarDate = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u;

/** Reads an ISO timestamp, a calendar date or a `Date`; undefined when invalid. */
export function readDate(value: Date | string | null | undefined) {
  if (value === null || value === undefined) return;

  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? undefined : value;

  const match = calendarDate.exec(value);

  const parsed = match?.groups
    ? new Date(
        Number(match.groups["year"]),
        Number(match.groups["month"]) - 1,
        Number(match.groups["day"]),
      )
    : new Date(value);

  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

const formats = {
  date: new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }),
  short: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }),
  time: new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }),
};

/**
 * "2 Dec 2026" (`date`), "2 Dec 2026 at 09:14" (`datetime`), "09:14"
 * (`time`) or "2 Dec" (`short`); "—" for nothing or an invalid value.
 */
export function formatDate(
  value: Date | string | null | undefined,
  style: DateStyle = "date",
) {
  const date = readDate(value);

  if (!date) return noDate;

  switch (style) {
    case "date": {
      return formats.date.format(date);
    }

    case "short": {
      return formats.short.format(date);
    }

    case "time": {
      return formats.time.format(date);
    }

    case "datetime": {
      return `${formats.date.format(date)} at ${formats.time.format(date)}`;
    }
  }
}

/**
 * The date to show for a decision, a list item or a search hit: when its
 * proposal was answered. Without an answer it is the date given when it was
 * logged, which for one logged once already decided is the day it was made.
 */
export function decisionDate({
  answeredAt,
  decidedOn,
}: {
  readonly answeredAt?: string | null | undefined;
  readonly decidedOn: string;
}) {
  return answeredAt ?? decidedOn;
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * A short age for cards: "just now", "5m ago", "3h ago", "2d ago", then the
 * date after seven days. Calendar dates read "today", "yesterday" and "2d
 * ago".
 */
export function formatAge(
  value: Date | string | null | undefined,
  now: Date = new Date(),
) {
  const date = readDate(value);

  if (!date) return noDate;

  if (typeof value === "string" && calendarDate.test(value)) {
    const days = Math.round((startOfDay(now).getTime() - date.getTime()) / day);

    if (days <= 0) return "today";

    if (days === 1) return "yesterday";

    return days <= 7 ? `${days}d ago` : formatDate(date);
  }

  const elapsed = Math.max(0, now.getTime() - date.getTime());

  if (elapsed < minute) return "just now";

  if (elapsed < hour) return `${Math.floor(elapsed / minute)}m ago`;

  if (elapsed < day) return `${Math.floor(elapsed / hour)}h ago`;

  if (elapsed <= 7 * day) return `${Math.floor(elapsed / day)}d ago`;

  return formatDate(date);
}
