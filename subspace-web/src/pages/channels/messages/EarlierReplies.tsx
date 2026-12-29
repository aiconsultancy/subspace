import { Link } from "@tanstack/react-router";

import { valueLinkClass } from "@/components/patterns/classes.ts";

import { replyCount } from "./request-label.ts";
import { ThreadLink } from "./ThreadLink.tsx";

export interface EarlierRepliesProps {
  /** The ID of the message they answer, which is not loaded. */
  readonly root: string;
  readonly replies: number;
}

/** Stands for the replies to a message further back than what is loaded. */
export function EarlierReplies({ root, replies }: EarlierRepliesProps) {
  return (
    <p className="flex min-h-[26px] flex-wrap items-stretch pr-2 text-[13px] text-muted-foreground">
      <ThreadLink
        thread={root}
        label={`${replyCount(replies)} to an earlier message`}
        className="flex flex-1 items-center rounded-md pr-3 pl-[50px] hover:bg-foreground/4 focus-visible:outline-2 focus-visible:outline-ring max-md:py-3"
      >
        <span>
          Replies to an earlier message ·{" "}
          <span className={valueLinkClass}>{replyCount(replies)}</span>
        </span>
      </ThreadLink>
      <Link
        to="."
        search={(previous) => ({ ...previous, message: root })}
        resetScroll={false}
        className={`${valueLinkClass} flex items-center max-md:py-3`}
      >
        Go to the message
      </Link>
    </p>
  );
}
