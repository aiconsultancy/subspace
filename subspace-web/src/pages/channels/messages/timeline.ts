import { foldName } from "@/lib/irc/message.ts";
import { isMessage } from "@/lib/irc/model.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

/** One row of a channel's messages, or of a thread's. */
export type TimelineRow =
  | { readonly type: "day"; readonly key: string; readonly time: number }
  | { readonly type: "event"; readonly key: string; readonly line: ChatLine }
  | {
      readonly type: "message";
      readonly key: string;
      readonly line: ChatLine;
      /** It goes on under the name and time of the message before it. */
      readonly continues: boolean;
    };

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

/** Lines as rows, with a line above each day. */
export function readTimeline(lines: readonly ChatLine[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let previous: ChatLine | undefined;

  for (const line of lines) {
    const key = line.id ?? `${line.time} ${line.from ?? ""} ${line.text}`;

    if (
      previous === undefined ||
      new Date(previous.time).toDateString() !==
        new Date(line.time).toDateString()
    ) {
      rows.push({ type: "day", key: `day ${key}`, time: line.time });
      previous = undefined;
    }

    rows.push(
      isMessage(line)
        ? { type: "message", key, line, continues: continues(previous, line) }
        : { type: "event", key, line },
    );
    previous = line;
  }

  return rows;
}
