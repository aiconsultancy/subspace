import { isMessage } from "@/lib/irc/model.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

/**
 * The replies among a channel's lines, by the ID of the message that starts
 * their thread. A reply to a reply belongs to the same thread; when the first
 * message is not held, its ID still names the thread.
 */
export function readThreads(lines: readonly ChatLine[]) {
  const parents = new Map(
    lines.flatMap(({ id, replyTo }) => (id === null ? [] : [[id, replyTo]])),
  );

  const rootOf = (replyTo: string) => {
    const path = new Set<string>();
    let root = replyTo;

    for (;;) {
      // Two messages that answer each other have no first one.
      if (path.has(root)) return null;

      path.add(root);

      const parent = parents.get(root) ?? null;

      if (parent === null) return root;

      root = parent;
    }
  };

  const threads = new Map<string, ChatLine[]>();

  for (const line of lines) {
    const root =
      line.replyTo !== null && isMessage(line) ? rootOf(line.replyTo) : null;

    if (root === null) continue;

    const replies = threads.get(root);

    if (replies === undefined) threads.set(root, [line]);
    else replies.push(line);
  }

  return threads as ReadonlyMap<string, readonly ChatLine[]>;
}
