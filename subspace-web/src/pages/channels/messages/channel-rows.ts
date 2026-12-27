import { isMessage } from "@/lib/irc/model.ts";

import { readThreadRoots, readThreads } from "./threads.ts";
import { readTimeline } from "./timeline.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { TimelineRow } from "./timeline.ts";

/** One row of a channel, which shows replies as a count and not one by one. */
export type ChannelRow =
  | Exclude<TimelineRow, { readonly type: "event" }>
  /** In the place of the first reply to a message that is not held. */
  | {
      readonly type: "earlier";
      readonly key: string;
      readonly root: string;
      readonly replies: number;
    }
  /** People who came and went one after the other, or one other event. */
  | {
      readonly type: "events";
      readonly key: string;
      readonly lines: readonly ChatLine[];
    }
  /** What follows was new when the reader came. */
  | { readonly type: "unread"; readonly key: "unread" };

export interface ChannelRows {
  /**
   * The day of the first row. It is no row itself: older messages move it,
   * and the list holds its place by its rows.
   */
  readonly firstDay: number | null;
  readonly rows: readonly ChannelRow[];
}

/** What was new when the reader came: after one time, up to another. */
export interface UnreadSpan {
  readonly after: number;
  readonly until: number;
}

export interface ChannelRowsOptions {
  readonly unread: UnreadSpan | null;
  /** No older messages can come before the first one here. */
  readonly isWhole: boolean;
}

/**
 * What the channel shows of its lines: no replies, but the first one where
 * the message they answer is not held. None of those stands before the first
 * message, as what they answer may be in the next page.
 */
function shownLines(lines: readonly ChatLine[], isWhole: boolean) {
  const roots = readThreadRoots(lines);

  const told = new Set(
    lines.flatMap((line) => (isMessage(line) ? (line.id ?? []) : [])),
  );

  const shown: ChatLine[] = [];

  for (const line of lines) {
    const root = roots.get(line);

    if (root !== undefined) {
      if (told.has(root) || (shown.length === 0 && !isWhole)) continue;

      told.add(root);
    }

    shown.push(line);
  }

  return shown;
}

const isComingOrGoing = ({ kind }: ChatLine) =>
  kind === "join" || kind === "part" || kind === "quit" || kind === "nick";

/** The events that `line` makes one row with, when `last` is the row before. */
const eventsBefore = (last: ChannelRow | undefined, line: ChatLine) =>
  last?.type === "events" &&
  [...last.lines, line].every((event) => isComingOrGoing(event))
    ? last.lines
    : [];

/** Whether the reader has written something since `span`. */
const isAnswered = (lines: readonly ChatLine[], { until }: UnreadSpan) =>
  lines.some((line) => line.own && isMessage(line) && line.time > until);

const isNew = ({ own, time }: ChatLine, { after, until }: UnreadSpan) =>
  !own && time > after && time <= until;

/** A channel's lines as rows. */
export function readChannelRows(
  lines: readonly ChatLine[],
  { unread, isWhole }: ChannelRowsOptions,
): ChannelRows {
  const roots = readThreadRoots(lines);
  const threads = readThreads(lines);
  const [first, ...rest] = readTimeline(shownLines(lines, isWhole));
  const rows: ChannelRow[] = [];
  /** Null once the line above the new messages has its place, or needs none. */
  let span = unread !== null && isAnswered(lines, unread) ? null : unread;

  for (const row of rest) {
    if (row.type === "day") rows.push(row);
    else if (row.type === "event") {
      const before = eventsBefore(rows.at(-1), row.line);

      if (before.length > 0) rows.pop();

      // Known by its last line, as the page before may hold its first ones.
      rows.push({ type: "events", key: row.key, lines: [...before, row.line] });
    } else {
      const root = roots.get(row.line);

      if (root !== undefined) {
        const replies = threads.get(root)?.length ?? 0;

        rows.push({ type: "earlier", key: `earlier ${root}`, root, replies });
        continue;
      }

      if (span !== null && isNew(row.line, span)) {
        span = null;

        // Before the first message, the next page may hold more new ones.
        if (rows.length > 0 || isWhole)
          rows.push({ type: "unread", key: "unread" });
      }

      const continues = row.continues && rows.at(-1)?.type === "message";

      rows.push({ ...row, continues });
    }
  }

  return { firstDay: first?.type === "day" ? first.time : null, rows };
}

/** When the newest message among `rows` was sent; null when there is none. */
export function newestTime(rows: readonly ChannelRow[]) {
  const newest = rows.findLast((row) => row.type === "message");

  return newest?.line.time ?? null;
}

/** What others have said in the channel since `time`. */
export const messagesSince = (rows: readonly ChannelRow[], time: number) =>
  rows.flatMap((row) =>
    row.type === "message" && !row.line.own && row.line.time > time
      ? [row.line]
      : [],
  );
