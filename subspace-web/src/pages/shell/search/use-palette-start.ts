import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { recentSearches } from "@/lib/search-recents.ts";

import { useSearchPages } from "./use-search-pages.ts";

/**
 * What the palette holds before any search: the projects to narrow it to,
 * the records opened lately and the pages this person can go to.
 */
export function usePaletteStart(user: string) {
  const pages = useSearchPages();

  const projects = (useProjectDirectory().data ?? []).filter(
    ({ archived }) => !archived,
  );

  return {
    projects,
    pages,
    recent: recentSearches(user).filter((row) =>
      projects.some(({ key }) => key === row.projectKey),
    ),
  };
}
