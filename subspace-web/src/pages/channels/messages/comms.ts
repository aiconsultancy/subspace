import { isMessage } from "@/lib/irc/model.ts";

import { readThreads } from "./threads.ts";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { ChatLine } from "@/lib/irc/model.ts";

/** A message that is for the person: it names them, or answers them. */
export interface CommsMessage {
  readonly kind: "mention" | "reply";
  readonly line: ChatLine;
  /** The thread it is in; null outside one. */
  readonly thread: string | null;
  readonly unread: boolean;
}

const read = new WeakMap<ChannelView, readonly CommsMessage[]>();

function readComms({ lines, readUntil }: ChannelView): CommsMessage[] {
  const own = new Set(
    lines.flatMap((line) => (line.own && line.id !== null ? [line.id] : [])),
  );

  const threads = new Map(
    [...readThreads(lines)].flatMap(([root, replies]) =>
      replies.map((reply) => [reply, root] as const),
    ),
  );

  return lines.flatMap((line) => {
    if (line.own || !isMessage(line)) return [];

    const isReply = line.replyTo !== null && own.has(line.replyTo);

    if (!line.mention && !isReply) return [];

    return [
      {
        kind: line.mention ? "mention" : "reply",
        line,
        thread: threads.get(line) ?? null,
        unread: line.time > (readUntil ?? 0),
      },
    ];
  });
}

/** The mentions and replies among what is held of a channel, oldest first. */
export function commsMessages(view: ChannelView): readonly CommsMessage[] {
  const known = read.get(view) ?? readComms(view);

  read.set(view, known);

  return known;
}
