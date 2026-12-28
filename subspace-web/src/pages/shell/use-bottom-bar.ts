import { useLocation } from "@tanstack/react-router";

import {
  inboxReadDenied,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";
import { useSearchSupport } from "@/integrations/search/support.ts";
import { useLiveWaitingDecisions } from "@/pages/decisions/use-waiting-decisions.ts";

import { activeRailItem } from "./rail-active.ts";

import type { WorkPage } from "./work-pages.ts";

/** One of the menu's pages, under the same name. */
type BottomBarPage = Extract<
  WorkPage,
  { id: "decisions" | "inbox" | "myIssues" }
> & {
  /** What waits there for the person, once it is known. */
  readonly count?: number | undefined;
  /** What the count is of, for screen readers. */
  readonly counted?: string;
};

/** The pages in the bottom bar that this person can use, and whether they can search. */
export function useBottomBar() {
  const { pathname, search } = useLocation();
  const searchable = useSearchSupport();
  // The rail's Inbox entry keeps these counts fresh.
  const inbox = useUnreadCounts();
  const waiting = useLiveWaitingDecisions();

  const pages: readonly BottomBarPage[] = [
    { id: "myIssues", to: "/issues/mine", title: "My issues" },
    {
      id: "inbox",
      to: "/inbox",
      title: "Inbox",
      count: inbox.data?.total,
      counted: "unread",
    },
    {
      id: "decisions",
      to: "/decisions",
      title: "Decisions",
      count: waiting,
      counted: "waiting for you",
    },
  ];

  return {
    pages: inboxReadDenied(inbox.error)
      ? pages.filter(({ id }) => id !== "inbox")
      : pages,
    current: activeRailItem(pathname, search),
    searchable,
  };
}
