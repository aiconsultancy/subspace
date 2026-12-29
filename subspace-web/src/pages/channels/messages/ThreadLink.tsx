import { Link } from "@tanstack/react-router";
import { use } from "react";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";

import { openThread } from "./details-search.ts";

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
  const { to, search, resetScroll } = openThread(thread);

  return (
    <Link
      to={to}
      search={search}
      resetScroll={resetScroll}
      aria-label={label}
      tabIndex={use(ContentTabIndexContext)}
      onClick={onClick}
      className={className}
    >
      {children}
    </Link>
  );
}
