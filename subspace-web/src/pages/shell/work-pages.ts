import type { Me } from "@/integrations/identity/types.ts";

/**
 * The home page, which the logo links to, and the pages under Work, in the
 * order of the menu. To add one, add it here, draw an icon with its `id` as the
 * name in `Icon.tsx`, and answer that `id` for its address in `activeRailItem`.
 * Search then finds it too.
 */
const pages = [
  { id: "needsYou", to: "/", title: "Needs you" },
  { id: "inbox", to: "/inbox", title: "Inbox" },
  { id: "channels", to: "/channels", title: "Channels" },
  { id: "myIssues", to: "/issues/mine", title: "My issues" },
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

export type WorkPage = (typeof pages)[number];

/** The directory linked below the Work section and offered in search. */
export const initiativeDirectoryPage = {
  to: "/initiatives",
  title: "Manage initiatives",
} as const;

/**
 * The pages of this list that the menu and search offer this person. Inbox and
 * Channels also wait for their own reads, in their menu items and in
 * `useSearchPages`, which leaves out Needs you when home opens something else.
 */
export function workPages(me: Me): readonly WorkPage[] {
  return pages.filter(
    ({ id }) =>
      id !== "projectEvidence" || me.features.includes("projectEvidence"),
  );
}
