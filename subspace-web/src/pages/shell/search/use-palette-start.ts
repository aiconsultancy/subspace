import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { recentSearches } from "@/lib/search-recents.ts";

import { useSearchPages } from "./use-search-pages.ts";

import type { Project } from "@/integrations/projects/types.ts";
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
export function usePaletteStart(user: string) {
  const identity = useIdentity();
  const pages = useSearchPages();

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
      ({ projectKey }) =>
        projectKey === null || projects.some(({ key }) => key === projectKey),
    ),
  };
}
