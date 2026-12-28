import { homePath } from "./rail-active.ts";

/**
 * The pages under Work in the main menu, in its order. Search offers the same
 * ones. An `id` names the page's icon too, and `activeRailItem` answers it.
 */
export const workPages = [
  { id: "inbox", to: "/inbox", title: "Inbox" },
  { id: "channels", to: "/channels", title: "Channels" },
  { id: "myIssues", to: homePath, title: "My issues" },
  { id: "issues", to: "/issues", title: "Issues" },
  { id: "trackers", to: "/trackers", title: "Trackers" },
  { id: "decisions", to: "/decisions", title: "Decisions" },
  { id: "projects", to: "/projects", title: "Projects" },
  { id: "documents", to: "/documents", title: "Documents" },
  {
    id: "projectEvidence",
    to: "/project-evidence",
    title: "Project evidence",
  },
] as const;

export type WorkPage = (typeof workPages)[number];
