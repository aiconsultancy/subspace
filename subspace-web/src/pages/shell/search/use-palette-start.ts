import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import {
  inboxReadDenied,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { recentSearches } from "@/lib/search-recents.ts";
import { useRailAccess } from "@/pages/shell/use-rail-access.ts";

/** The pages of the main menu, in its order. A test compares the two. */
export const searchPages = [
  { to: "/issues/mine", title: "My issues" },
  { to: "/inbox", title: "Inbox", when: "inbox" },
  { to: "/channels", title: "Channels", when: "channels" },
  { to: "/issues", title: "Issues" },
  { to: "/trackers", title: "Trackers" },
  { to: "/decisions", title: "Decisions" },
  { to: "/projects", title: "Projects" },
  { to: "/documents", title: "Documents" },
  { to: "/project-evidence", title: "Project evidence", when: "evidence" },
  { to: "/admin/people", title: "People", when: "admin" },
  { to: "/admin/access", title: "Initiatives and access", when: "admin" },
  { to: "/admin/fleet-access", title: "Fleet access", when: "fleetAccess" },
  { to: "/admin/fleet-activity", title: "Fleet activity", when: "admin" },
] as const;

const actions = [
  { id: "newIssue", title: "New issue", context: "", when: "canCreate" },
  { id: "giveAccess", title: "Give access", context: "Admin", when: "admin" },
] as const;

/** A page or action, with the area of the menu it belongs to, if any. */
interface Offer {
  readonly title: string;
  readonly context: string;
}

export interface PageOffer extends Offer {
  readonly to: (typeof searchPages)[number]["to"];
}

export interface ActionOffer extends Offer {
  readonly id: (typeof actions)[number]["id"];
}

export interface Offers {
  readonly pages: readonly PageOffer[];
  readonly actions: readonly ActionOffer[];
}

/**
 * What the palette holds before any search: the projects to narrow it to,
 * the records opened lately, and the pages this person's main menu links to
 * with what they may do from anywhere.
 */
export function usePaletteStart(user: string) {
  const { api } = useServices();
  const { identity, adminPages } = useRailAccess();
  const fleets = useQuery(operatedFleetsQuery(api));

  const projects = (useProjectDirectory().data ?? []).filter(
    ({ archived }) => !archived,
  );

  const allowed = {
    inbox: !inboxReadDenied(useUnreadCounts().error),
    channels: (fleets.data ?? []).length > 0,
    evidence: useProjectEvidenceSupport(),
    admin: identity.me.isAdmin,
    fleetAccess: adminPages.some(({ to }) => to === "/admin/fleet-access"),
    canCreate: editableProjects(identity, projects).length > 0,
  };

  const offers: Offers = {
    pages: searchPages.flatMap((page) => {
      if ("when" in page && !allowed[page.when]) return [];

      return { ...page, context: page.to.startsWith("/admin/") ? "Admin" : "" };
    }),
    actions: actions.filter(({ when }) => allowed[when]),
  };

  return {
    projects,
    offers,
    recent: recentSearches(user).filter(
      ({ projectKey }) =>
        projectKey === null || projects.some(({ key }) => key === projectKey),
    ),
  };
}
