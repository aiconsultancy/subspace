import { cn } from "cn";

import { buttonVariants } from "@/components/ui/button.tsx";

import { ReplyLink } from "./ReplyLink.tsx";

import type { ReactionGroup } from "@/lib/irc/reactions.ts";
import type { Conversation } from "./conversation.ts";
import type { OnReact } from "./Reactions.tsx";

const thumbsUp = "👍";

const actionClass = buttonVariants({
  variant: "ghost",
  size: "xs",
  className:
    "text-muted-foreground pointer-coarse:-my-2.5 pointer-coarse:h-11 pointer-coarse:min-w-11",
});

export interface MessageActionsProps {
  readonly conversation: Conversation;
  readonly sender: string;
  /** The thread to reply in; null inside a thread, which has its own box. */
  readonly thread: string | null;
  /** The reactions the message has. */
  readonly groups: readonly ReactionGroup[];
  readonly onReact: OnReact;
  /** The message's own, as its actions follow it in the order of Tab. */
  readonly tabIndex: number;
}

/**
 * What the reader can do with a message. A mouse or the keyboard on the
 * message shows them. For touch they are always there, beside the text.
 */
export function MessageActions({
  conversation,
  sender,
  thread,
  groups,
  onReact,
  tabIndex,
}: MessageActionsProps) {
  // No reaction can be sent just now.
  const isOffline = !conversation.view.joined;

  const liked = groups.some(
    ({ reaction, own }) => own && reaction === thumbsUp,
  );

  return (
    <div className="absolute top-1 right-2 flex rounded-md border border-line bg-popover opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100 pointer-coarse:static pointer-coarse:float-right pointer-coarse:border-0 pointer-coarse:bg-transparent pointer-coarse:opacity-100">
      <button
        type="button"
        aria-label={`Thumbs up for ${sender}`}
        aria-pressed={liked}
        aria-disabled={isOffline}
        onClick={() => {
          if (!isOffline) onReact(thumbsUp, !liked);
        }}
        tabIndex={tabIndex}
        className={cn(
          actionClass,
          "aria-disabled:opacity-50",
          liked && "bg-primary/10",
        )}
      >
        {thumbsUp}
      </button>
      {thread === null ? null : (
        <ReplyLink
          conversation={conversation}
          sender={sender}
          thread={thread}
          tabIndex={tabIndex}
          className={actionClass}
        />
      )}
    </div>
  );
}
