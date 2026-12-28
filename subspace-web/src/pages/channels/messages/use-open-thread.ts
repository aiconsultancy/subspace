import { useLayoutEffect, useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";

import { readThreads, threadOf } from "./threads.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

function findThread(lines: readonly ChatLine[], opened: string) {
  const root = threadOf(lines, opened);

  return {
    /** The ID of the first message, whether or not it is held. */
    root,
    first: lines.find(({ id }) => id === root),
    replies: readThreads(lines).get(root) ?? [],
  };
}

/**
 * The thread that the message `opened` starts, or is a reply in. A thread's
 * first message can turn out to answer an earlier one once that is loaded;
 * what was being written in the thread then moves with it.
 */
export function useOpenThread(
  { fleet, channel, view: { lines } }: Conversation,
  opened: string,
) {
  const chatDrafts = chatDraftsFor(useServices());
  const thread = useMemo(() => findThread(lines, opened), [lines, opened]);
  const { root, replies } = thread;

  useLayoutEffect(() => {
    for (const { id } of replies)
      if (id !== null)
        chatDrafts.move(
          chatDraftKey({ fleet, channel }, id),
          chatDraftKey({ fleet, channel }, root),
        );
  }, [chatDrafts, fleet, channel, root, replies]);

  return thread;
}
