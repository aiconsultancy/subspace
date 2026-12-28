import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { recentSearches, rememberSearch } from "@/lib/search-recents.ts";

import { useSearchPages } from "./use-search-pages.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { SearchPick } from "@/lib/search-recents.ts";

/**
 * What the palette holds before any search: the projects to narrow it to,
 * the records opened lately and the pages this person can go to.
 */
export function usePaletteStart(identity: Identity) {
  const user = identity.me.userId;
  const pages = useSearchPages(identity);

  const projects = (useProjectDirectory().data ?? []).filter(
    ({ archived }) => !archived,
  );

  return {
    projects,
    pages,
    recent: recentSearches(user).filter(
      (row) =>
        row.projectKey === null ||
        projects.some(({ key }) => key === row.projectKey),
    ),
    /** Keeps a record for the next time. */
    remember: (record: SearchPick) => {
      rememberSearch(user, record);
    },
  };
}
