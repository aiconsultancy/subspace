import { isMessage } from "@/lib/irc/model.ts";
import { oncePer } from "@/lib/once-per.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

interface Threads {
  /** The replies of each thread, by the ID of the message that starts it. */
  readonly replies: ReadonlyMap<string, readonly ChatLine[]>;
  /** The ID of the message that starts the thread a reply is in. */
  readonly roots: ReadonlyMap<ChatLine, string>;
}

/** Finds the message a chain of replies starts from, by any ID in the chain. */
function rootFinder(lines: readonly ChatLine[]) {
  const parents = new Map(
    lines.flatMap(({ id, replyTo }) => (id === null ? [] : [[id, replyTo]])),
  );

  const roots = new Map<string, string | null>();

  return (id: string) => {
    const path = new Set<string>();
    let at = id;
    let root = roots.get(id);

    while (root === undefined) {
      // Messages that answer each other have no first one.
      if (path.has(at)) root = null;
      else {
        path.add(at);

        const parent: string | null = parents.get(at) ?? null;

        root = parent === null ? at : roots.get(parent);
        at = parent ?? at;
      }
    }

    for (const passed of path) roots.set(passed, root);

    return root;
  };
}

function findThreads(lines: readonly ChatLine[]): Threads {
  const rootOf = rootFinder(lines);
  const replies = new Map<string, ChatLine[]>();
  const roots = new Map<ChatLine, string>();

  for (const line of lines) {
    const root =
      line.replyTo !== null && isMessage(line) ? rootOf(line.replyTo) : null;

    if (root === null) continue;

    roots.set(line, root);

    const others = replies.get(root);

    if (others === undefined) replies.set(root, [line]);
    else others.push(line);
  }

  return { replies, roots };
}

/** Every row of a channel asks for its threads, which change with its lines. */
const threadsOf = oncePer(findThreads);

/**
 * The replies among a channel's lines, by the ID of the message that starts
 * their thread. A reply to a reply belongs to the same thread; when the first
 * message is not held, its ID still names the thread. Messages that answer
 * each other are in no thread, and so stay in the channel.
 */
export const readThreads = (lines: readonly ChatLine[]) =>
  threadsOf(lines).replies;

/** The ID of the message that starts the thread each reply is in. */
export const readThreadRoots = (lines: readonly ChatLine[]) =>
  threadsOf(lines).roots;

/** The thread of the message with this ID, which it starts unless it is a reply. */
export function threadOf(lines: readonly ChatLine[], id: string) {
  const line = lines.find((held) => held.id === id);

  return (line && readThreadRoots(lines).get(line)) ?? id;
}
