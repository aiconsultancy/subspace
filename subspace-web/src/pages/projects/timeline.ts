/**
 * The project timeline: milestones laid out to scale between the project's
 * start and the later of its last milestone and its target, with today
 * marked and a tick on the first of each month. Dates are calendar dates
 * (`yyyy-MM-dd`), handled in UTC so they never shift.
 */
import type { Milestone } from "@/integrations/milestones/types.ts";

export interface TimelineMark {
  readonly id: string;
  /** The short label above the dot: the name's code ("M0"), else its position. */
  readonly code: string;
  /** The name without its code. */
  readonly name: string;
  readonly date: string;
  /** Where on the axis, 0 to 100. */
  readonly at: number;
  readonly next: boolean;
  readonly done: boolean;
  /** The last dated milestone. */
  readonly last: boolean;
}

export interface TimelineTick {
  readonly date: string;
  /** "Dec", "Jan"… */
  readonly label: string;
  readonly at: number;
}

export interface UndatedMilestone {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

export interface TimelineLayout {
  readonly from: string;
  readonly to: string;
  /** Where today sits, or null when it is outside the range. */
  readonly today: number | null;
  /** How much of the axis lies before today, 0 to 100. */
  readonly elapsed: number;
  readonly marks: readonly TimelineMark[];
  readonly ticks: readonly TimelineTick[];
  /** Milestones with no date: listed, not drawn. */
  readonly undated: readonly UndatedMilestone[];
}

export interface TimelineInput {
  readonly start: string | null;
  readonly target: string | null;
  /** Today as `yyyy-MM-dd`, from the browser's date. */
  readonly today: string;
  readonly milestones: readonly Milestone[];
}

const dayMs = 86_400_000;
const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
const codePattern = /^(?<code>[A-Z]\d+)\b[\s:.-]*(?<rest>.*)$/u;

const monthFormat = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  timeZone: "UTC",
});

function time(date: string) {
  return Date.parse(`${date}T00:00:00Z`);
}

function isDate(value: string | null | undefined): value is string {
  return (
    value !== null &&
    value !== undefined &&
    isoDate.test(value) &&
    !Number.isNaN(time(value))
  );
}

function toIso(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Today in the browser's time zone, as `yyyy-MM-dd`. */
export function localToday(now: Date = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");

  return `${now.getFullYear()}-${month}-${day}`;
}

/** "M0 Decisions and access" → "M0" and "Decisions and access"; else the position. */
export function splitCode(name: string, index: number) {
  const trimmed = name.trim();
  const groups = codePattern.exec(trimmed)?.groups;
  const code = groups?.["code"];
  const rest = groups?.["rest"];

  return code !== undefined && rest !== undefined && rest !== ""
    ? { code, name: rest }
    : { code: String(index + 1), name: trimmed };
}

function monthTicks(from: string, to: string, at: (date: string) => number) {
  const ticks: TimelineTick[] = [];
  const first = new Date(time(from));
  const end = time(to);
  const year = first.getUTCFullYear();
  const month = first.getUTCMonth();
  let offset = 1;
  let tick = Date.UTC(year, month + offset, 1);

  while (tick <= end) {
    const date = toIso(tick);

    ticks.push({ date, label: monthFormat.format(tick), at: at(date) });
    offset += 1;
    tick = Date.UTC(year, month + offset, 1);
  }

  return ticks;
}

/** Lays out the timeline; null when no milestone has a date. */
export function layoutTimeline(input: TimelineInput): TimelineLayout | null {
  const named = input.milestones
    .toSorted((a, b) => a.sortOrder - b.sortOrder)
    .map((milestone, index) => ({
      milestone,
      ...splitCode(milestone.name, index),
    }));

  const dated = named
    .flatMap((item) =>
      isDate(item.milestone.targetDate)
        ? [{ ...item, date: item.milestone.targetDate }]
        : [],
    )
    .toSorted((a, b) => a.date.localeCompare(b.date));

  const undated = named
    .filter((item) => !isDate(item.milestone.targetDate))
    .map((item) => ({
      id: item.milestone.id,
      code: item.code,
      name: item.name,
    }));

  const lastDate = dated.at(-1)?.date;

  if (lastDate === undefined) return null;

  const from = isDate(input.start)
    ? input.start
    : ([...dated.map((item) => item.date), input.today].toSorted()[0] ??
      lastDate);

  let to =
    isDate(input.target) && input.target > lastDate ? input.target : lastDate;

  if (time(to) <= time(from)) to = toIso(time(from) + dayMs);

  const span = time(to) - time(from);

  const at = (date: string) =>
    Math.round(
      Math.min(100, Math.max(0, ((time(date) - time(from)) / span) * 100)) *
        100,
    ) / 100;

  const marked = dated.findIndex((item) => item.milestone.status === "next");

  const next =
    marked === -1
      ? dated.findIndex(
          (item) =>
            item.milestone.status !== "done" && item.date >= input.today,
        )
      : marked;

  let elapsed = at(input.today);

  if (input.today < from) elapsed = 0;
  else if (input.today > to) elapsed = 100;

  return {
    from,
    to,
    today: input.today >= from && input.today <= to ? at(input.today) : null,
    elapsed,
    marks: dated.map((item, index) => ({
      id: item.milestone.id,
      code: item.code,
      name: item.name,
      date: item.date,
      at: at(item.date),
      next: index === next,
      done: item.milestone.status === "done",
      last: index === dated.length - 1,
    })),
    ticks: monthTicks(from, to, at),
    undated,
  };
}
