import { foldName } from "@/lib/irc/message.ts";
import { isMessage } from "@/lib/irc/model.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

/** One row of a channel's messages. */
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

/** Whether `next` belongs under the heading of `previous`, as in the desktop app. */
function continues(previous: ChatLine | undefined, next: ChatLine) {
  return (
    previous !== undefined &&
    isMessage(previous) &&
    previous.from !== null &&
    sameName(previous.from, next.from) &&
    sameName(previous.account, next.account) &&
    (previous.kind === "notice") === (next.kind === "notice") &&
    next.time >= previous.time &&
    next.time - previous.time <= groupMs
  );
}

/** A channel's lines as rows, with a line above each day. */
export function readTimeline(lines: readonly ChatLine[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let previous: ChatLine | undefined;

  for (const line of lines) {
    const key = line.id ?? `${line.time} ${line.from ?? ""} ${line.text}`;
    const day = new Date(line.time).toDateString();

    if (
      previous === undefined ||
      new Date(previous.time).toDateString() !== day
    ) {
      rows.push({ type: "day", key: `day ${day}`, time: line.time });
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
