import { useMemo, useRef } from "react";

import { readChannelRows } from "./channel-rows.ts";
import { useMarkRead } from "./use-mark-read.ts";
import { useMessageRows } from "./use-message-rows.ts";
import { useNewCount } from "./use-new-count.ts";
import { useOlderMessages } from "./use-older-messages.ts";
import { useOwnMessages } from "./use-own-messages.ts";
import { useUnreadSpan } from "./use-unread-span.ts";
import { useWantedMessage } from "./use-wanted-message.ts";

import type { Conversation } from "./conversation.ts";

/** A channel's messages as rows, and all that moves the reader among them. */
export function useMessageList(conversation: Conversation) {
  const { channel, chat, view } = conversation;
  const { lines } = view;
  const isWhole = view.older === "none";
  const list = useRef<HTMLElement>(null);
  const unread = useUnreadSpan(view);

  const { firstDay, rows } = useMemo(
    () => readChannelRows(lines, { isWhole, unread }),
    [lines, isWhole, unread],
  );

  const state = useMessageRows(list, rows);
  const { virtualizer, firstInView, atNewest } = state;

  useOlderMessages(conversation, list, firstInView);
  useOwnMessages(rows, virtualizer.scrollToEnd);

  const wanted = useWantedMessage(conversation, list, rows, state);

  // Who is on the way to an older message has not seen the newest.
  useMarkRead(conversation, list, atNewest && !wanted.isWanted);

  /** For when what has the focus is about to go. */
  const focusList = () => {
    list.current?.focus({ preventScroll: true });
  };

  return {
    list,
    focusList,
    firstDay,
    rows,
    state,
    newCount: useNewCount(rows, atNewest),
    isMissing: wanted.isMissing,
    dismissMissing: () => {
      wanted.dismiss();
      focusList();
    },
    retry: () => {
      chat.loadOlder(channel.name);
      focusList();
    },
    join: () => {
      chat.join(channel.name);
      focusList();
    },
    jump: () => {
      virtualizer.scrollToEnd();
      focusList();
    },
  };
}
