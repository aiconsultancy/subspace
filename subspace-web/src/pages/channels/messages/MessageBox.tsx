import { useEffect, useId, useRef } from "react";

import { Button } from "@/components/ui/button.tsx";
import { useChatDraft } from "@/integrations/chat/use-chats.ts";

import { MessageInput } from "./MessageInput.tsx";
import { addressTo } from "./nick-suggestions.ts";
import { UnsentNotice } from "./UnsentNotice.tsx";
import { useAskedFocus } from "./use-asked-focus.ts";
import { useSend, useUnsent } from "./use-send.ts";

import type { Conversation } from "./conversation.ts";

export interface MessageBoxProps {
  readonly conversation: Conversation;
  /** The ID of the message whose thread it replies in; null for the channel. */
  readonly thread: string | null;
  readonly onSend?: () => void;
}

/** Writes and sends messages, and keeps those that did not arrive. */
export function MessageBox({ conversation, thread, onSend }: MessageBoxProps) {
  const { fleet, channel, chat } = conversation;

  const { key, waiting, send, sendAgain, edit, dismiss } = useSend(
    conversation,
    thread,
  );

  const [text, write] = useChatDraft(key);
  const unsent = useUnsent(conversation, thread);
  const underWay = unsent.findLast(({ result }) => result === null);
  const field = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const nick = thread === null ? channel.officerNick : null;

  useAskedFocus(field, key);
  useEffect(
    () => () => {
      chat.setTyping(channel.name, "done");
    },
    [chat, channel.name],
  );

  const change = (next: string) => {
    write(next);
    chat.setTyping(channel.name, next.trim() === "" ? "done" : "active");
  };

  // A pressed button can go or be disabled, and would drop the focus.
  const thenFocus = (action: () => void) => () => {
    action();
    field.current?.focus();
  };

  const submit = () => {
    if (send()) onSend?.();
  };

  return (
    <div className="flex flex-col gap-2">
      {unsent.map((message) =>
        message.result === null ? null : (
          <UnsentNotice
            key={message.id}
            text={message.text}
            result={message.result}
            canSend={waiting === null}
            onSendAgain={thenFocus(() => {
              sendAgain(message);
            })}
            onEdit={thenFocus(() => {
              edit(message);
            })}
            onDismiss={thenFocus(() => {
              dismiss(message);
            })}
          />
        ),
      )}
      <div className="rounded-lg border border-input bg-background p-2 focus-within:border-primary dark:bg-card">
        <MessageInput
          ref={field}
          label={
            thread === null ? `Message ${channel.name}` : "Reply in the thread"
          }
          describedBy={waiting === null ? undefined : hintId}
          text={text}
          officers={fleet.officers}
          onChange={change}
          onSend={submit}
        />
        <div className="flex items-center gap-2">
          {nick === null ? null : (
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-base text-muted-foreground max-md:size-11"
              aria-label="Address the officer"
              onClick={thenFocus(() => {
                change(addressTo(nick, text));
              })}
            >
              <span aria-hidden="true">@</span>
            </Button>
          )}
          <p
            id={hintId}
            className="line-clamp-2 min-w-0 flex-1 text-xs text-muted-foreground wrap-anywhere"
          >
            {waiting ?? (underWay ? `Sending: ${underWay.text}` : null)}
          </p>
          <Button
            size="sm"
            className="h-7.5 max-md:h-11"
            disabled={waiting !== null || text.trim() === ""}
            onClick={thenFocus(submit)}
          >
            {thread === null ? "Send" : "Reply"}
          </Button>
        </div>
      </div>
    </div>
  );
}
