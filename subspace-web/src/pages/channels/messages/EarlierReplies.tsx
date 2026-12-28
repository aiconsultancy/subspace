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
    <p className="flex min-h-[26px] flex-wrap items-center gap-x-3 px-2 pl-[50px] text-[13px] text-muted-foreground">
      <span>
        Replies to an earlier message ·{" "}
        <ThreadLink
          thread={root}
          label={`${replyCount(replies)} to an earlier message`}
          className={`${valueLinkClass} max-md:py-3`}
        >
          {replyCount(replies)}
        </ThreadLink>
      </span>
      <Link
        to="."
        search={(previous) => ({ ...previous, message: root })}
        resetScroll={false}
        className={`${valueLinkClass} max-md:py-3`}
      >
        Go to the message
      </Link>
    </p>
  );
}
