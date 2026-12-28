import { editableProjects } from "@/integrations/issues/access.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { recentSearches, rememberSearch } from "@/lib/search-recents.ts";

import { useSearchPages } from "./use-search-pages.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { SearchPick } from "@/lib/search-recents.ts";
import type { Offer, PageOffer } from "./use-search-pages.ts";

export interface ActionOffer extends Offer {
  readonly id: "newIssue" | "giveAccess";
}

export interface Offers {
  readonly pages: readonly PageOffer[];
  readonly actions: readonly ActionOffer[];
  /** The projects New issue can start in. */
  readonly editable: readonly Project[];
}

/**
 * What the palette holds before any search: the projects to narrow it to,
 * the records opened lately, the pages this person can go to and what they
 * may do from anywhere.
 */
export function usePaletteStart(identity: Identity) {
  const user = identity.me.userId;
  const pages = useSearchPages(identity);

  const projects = (useProjectDirectory().data ?? []).filter(
    ({ archived }) => !archived,
  );

  const editable = editableProjects(identity, projects);
  const actions: ActionOffer[] = [];

  if (editable.length > 0)
    actions.push({ id: "newIssue", title: "New issue", context: "" });

  if (identity.me.isAdmin)
    actions.push({ id: "giveAccess", title: "Give access", context: "Admin" });

  const offers: Offers = { pages, actions, editable };

  return {
    projects,
    offers,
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
