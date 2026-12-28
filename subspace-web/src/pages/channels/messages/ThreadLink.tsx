import { Link } from "@tanstack/react-router";
import { use } from "react";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";

import type { ReactNode } from "react";

export interface ThreadLinkProps {
  /** The ID of the message that starts the thread. */
  readonly thread: string;
  /** What to call the link when its content does not say it all. */
  readonly label?: string;
  readonly onClick?: () => void;
  readonly className: string;
  readonly children: ReactNode;
}

/** Opens a thread beside the channel, which stays where it is. */
export function ThreadLink({
  thread,
  label,
  onClick,
  className,
  children,
}: ThreadLinkProps) {
  return (
    <Link
      to="."
      search={(previous) => ({
        ...previous,
        details: "thread",
        thread,
        message: undefined,
      })}
      resetScroll={false}
      aria-label={label}
      tabIndex={use(ContentTabIndexContext)}
      onClick={onClick}
      className={className}
    >
      {children}
    </Link>
  );
}
