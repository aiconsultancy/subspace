import { useRouter } from "@tanstack/react-router";

import type { IssuesSearch } from "./issue-search.ts";

/** The pages that list a project's work and read the same search. */
const workPaths = ["/issues", "/trackers"] as const;

/**
 * Changes the search of the Issues or Trackers page. The address changes
 * before the next page is on screen, so a choice made on the way from one
 * to the other goes to the page being opened, not back to this one.
 */
export function useWorkSearch(own: (typeof workPaths)[number]) {
  const router = useRouter();

  return (patch: IssuesSearch, replace = false) => {
    const { pathname } = router.state.location;

    void router.navigate({
      to: workPaths.find((path) => path === pathname) ?? own,
      search: (previous) => ({ ...previous, ...patch }),
      replace,
    });
  };
}
