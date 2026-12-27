import { RowDivider } from "./RowDivider.tsx";
import { useToday } from "./use-today.ts";

const dayMs = 24 * 60 * 60_000;

const thisYear = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
});

const otherYear = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});

function dayLabel(time: number, today: Date) {
  const date = new Date(time);
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  // Rounded, since a day has 23 or 25 hours when the clocks change.
  const daysAgo = Math.round((today.getTime() - day.getTime()) / dayMs);

  if (daysAgo === 0) return "Today";

  if (daysAgo === 1) return "Yesterday";

  return (
    day.getFullYear() === today.getFullYear() ? thisYear : otherYear
  ).format(day);
}

/** The day that the messages under it are of. */
export function DayLine({ time }: { readonly time: number }) {
  return <RowDivider>{dayLabel(time, useToday())}</RowDivider>;
}
