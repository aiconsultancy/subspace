import { isMessage } from "@/lib/irc/model.ts";

import { readSender } from "./sender.ts";
import { readThreads } from "./threads.ts";

import type { ChannelRead } from "@/integrations/chat/read-record.ts";
import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { ChatLine } from "@/lib/irc/model.ts";
import type { Officer } from "@/pages/channels/channels.ts";

interface DirectedLine {
  readonly kind: "mention" | "reply";
  readonly line: ChatLine;
  /** The thread it is in; null outside one. */
  readonly thread: string | null;
}

/** A message that is for the person: it asks something of them, or answers them. */
export interface CommsMessage extends DirectedLine {
  readonly unread: boolean;
}

/** By a channel's lines, which are the same array until a line is added. */
const known = new WeakMap<readonly ChatLine[], readonly DirectedLine[]>();

function findDirected(lines: readonly ChatLine[]): DirectedLine[] {
  const own = new Set(lines.flatMap(({ id, own: mine }) => (mine ? [id] : [])));

  const threads = new Map(
    [...readThreads(lines)].flatMap(([root, replies]) =>
      replies.map((reply) => [reply, root] as const),
    ),
  );

  return lines.flatMap((line): DirectedLine[] => {
    const isReply = line.replyTo !== null && own.has(line.replyTo);

    return line.own || !isMessage(line) || !(line.addressed || isReply)
      ? []
      : [
          {
            kind: line.addressed ? "mention" : "reply",
            line,
            thread: threads.get(line) ?? null,
          },
        ];
  });
}

function directedLines(lines: readonly ChatLine[]) {
  const directed = known.get(lines) ?? findDirected(lines);

  known.set(lines, directed);

  return directed;
}

/**
 * The mentions and replies among what is held of a channel, oldest first.
 * What the fleet's own agents say is left out, as in the desktop app: their
 * answers show on the request. Nothing is unread until the channel's record
 * has started, and a reply in a thread stays so until that thread is opened.
 */
export function commsMessages(
  { lines, readUntil }: Pick<ChannelView, "lines" | "readUntil">,
  officers: readonly Officer[],
  read: ChannelRead | undefined,
): readonly CommsMessage[] {
  return directedLines(lines)
    .filter(({ line }) => readSender(officers, line).kind === "human")
    .map((message) => {
      const { line, thread } = message;

      return {
        ...message,
        unread:
          read !== undefined &&
          line.time > read.since &&
          !read.seen.has(line.id ?? "") &&
          (thread !== null || line.time > (readUntil ?? 0)),
      };
    });
}
