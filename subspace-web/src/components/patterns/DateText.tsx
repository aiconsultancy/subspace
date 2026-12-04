import { formatAge, formatDate, noDate } from "@/lib/format/dates.ts";

import type { DateStyle } from "@/lib/format/dates.ts";

export interface DateTextProps {
  /** An ISO timestamp or a `yyyy-MM-dd` calendar date. */
  readonly value: string | null | undefined;
  /** Date "2 Dec 2026" (default), datetime, time, short, or age ("3h ago"). */
  readonly format?: DateStyle | "age";
}

/** A date in British English, in the viewer's time zone, as a `<time>`. */
export function DateText({ value, format = "date" }: DateTextProps) {
  const text = format === "age" ? formatAge(value) : formatDate(value, format);

  if (value === null || value === undefined || text === noDate)
    return <span>{noDate}</span>;

  return (
    <time dateTime={value} title={formatDate(value, "datetime")}>
      {text}
    </time>
  );
}
