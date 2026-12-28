import { foldName } from "@/lib/irc/names.ts";
import { isMessage, lineKey } from "@/lib/irc/model.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

interface DayRow {
  readonly type: "day";
  readonly key: string;
  readonly time: number;
}

interface EventRow {
  readonly type: "event";
  readonly key: string;
  readonly line: ChatLine;
}

interface MessageLineRow {
  readonly type: "message";
  readonly key: string;
  readonly line: ChatLine;
  /** It goes on under the name and time of the message before it. */
  readonly continues: boolean;
}

/** What a channel and a thread both show. */
export type DayOrMessageRow = DayRow | MessageLineRow;

/** One row of a channel's messages. */
export type TimelineRow = EventRow | DayOrMessageRow;

/** Messages of one person this close together share one heading. */
const groupMs = 5 * 60_000;

const sameName = (left: string | null, right: string | null) =>
  foldName(left ?? "") === foldName(right ?? "");

/** Whether `next` belongs under the heading of `previous`. */
const continues = (previous: ChatLine | undefined, next: ChatLine) =>
  previous !== undefined &&
  previous.kind === next.kind &&
  previous.from !== null &&
  sameName(previous.from, next.from) &&
  sameName(previous.account, next.account) &&
  next.time >= previous.time &&
  next.time - previous.time <= groupMs;

/** Makes a row of each line, and one above each day. */
function withDays<Row>(
  lines: readonly ChatLine[],
  readRow: (line: ChatLine, previous: ChatLine | undefined) => Row,
) {
  const rows: (DayRow | Row)[] = [];
  let previous: ChatLine | undefined;

  for (const line of lines) {
    if (
      previous === undefined ||
      new Date(previous.time).toDateString() !==
        new Date(line.time).toDateString()
    ) {
      rows.push({ type: "day", key: `day ${lineKey(line)}`, time: line.time });
      previous = undefined;
    }

    rows.push(readRow(line, previous));
    previous = line;
  }

  return rows;
}

const messageRow = (
  line: ChatLine,
  previous: ChatLine | undefined,
): MessageLineRow => ({
  type: "message",
  key: lineKey(line),
  line,
  continues: continues(previous, line),
});

/** A channel's lines as rows. */
export const readTimeline = (lines: readonly ChatLine[]): TimelineRow[] =>
  withDays<EventRow | MessageLineRow>(lines, (line, previous) =>
    isMessage(line)
      ? messageRow(line, previous)
      : { type: "event", key: lineKey(line), line },
  );

/** A thread's replies as rows; they are all messages. */
export const readReplies = (lines: readonly ChatLine[]): DayOrMessageRow[] =>
  withDays(lines, messageRow);
