import { useLayoutEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  chatDraftKey,
  chatDraftsFor,
  joinTexts,
} from "@/integrations/chat/drafts.ts";
import { useChatDraft, useChatStatus } from "@/integrations/chat/use-chats.ts";

import type { UnsentMessage } from "@/integrations/chat/drafts.ts";
import type { Conversation } from "./conversation.ts";

/** Why nothing can be sent now, while the text can still be written. */
function useWaiting({ chat, view }: Conversation) {
  const status = useChatStatus(chat);

  if (status?.state !== "connected")
    return "You can send once the chat is connected.";

  return view.joined
    ? null
    : (view.refusal ?? "You can send once you are in the channel.");
}

/** Sends from the box of a channel, or of the thread that `thread` starts. */
export function useSend(conversation: Conversation, thread: string | null) {
  const { channel, chat, view } = conversation;
  const { lines } = view;
  const chatDrafts = chatDraftsFor(useServices());
  const key = chatDraftKey(conversation, thread);
  const { text: written, unsent } = useChatDraft(key);
  const waiting = useWaiting(conversation);

  // One that nobody confirmed can turn out to have arrived.
  useLayoutEffect(() => {
    chatDrafts.settle(lines);
  }, [chatDrafts, lines]);

  const deliver = (text: string) => {
    void chatDrafts.send(key, text, async (sentId) =>
      chat.send(channel.name, text, { replyTo: thread, sentId }),
    );
  };

  return {
    key,
    written,
    unsent,
    waiting,
    write: (text: string) => {
      chatDrafts.set(key, text);
    },
    /** Empties the box and sends what was in it; false when it cannot. */
    send: () => {
      const text = chatDrafts.get(key).text.trim();

      if (text === "" || waiting !== null) return false;

      chatDrafts.set(key, "");
      deliver(text);

      return true;
    },
    sendAgain: ({ id, text }: UnsentMessage) => {
      chatDrafts.discard(id);
      deliver(text);
    },
    /** Puts a message back in the box, above what was written since. */
    edit: ({ id, text }: UnsentMessage) => {
      chatDrafts.discard(id);
      chatDrafts.set(key, joinTexts(text, chatDrafts.get(key).text));
    },
    dismiss: ({ id }: UnsentMessage) => {
      chatDrafts.discard(id);
    },
  };
}
