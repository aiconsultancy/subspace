import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  inboxReadDenied,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";
import { adminPages } from "@/pages/admin/admin-pages.ts";
import { workPages } from "@/pages/shell/work-pages.ts";

import type { AdminPage } from "@/pages/admin/admin-pages.ts";
import type { WorkPage } from "@/pages/shell/work-pages.ts";

/** A page or action that search offers by name. */
export interface Offer {
  readonly title: string;
  /** The area or project it belongs to, if any. */
  readonly context: string;
  /** What else people call it, such as its tab’s name. */
  readonly names?: readonly string[];
}

export interface PageOffer extends Offer {
  readonly to: WorkPage["to"] | AdminPage["to"];
  /** What Fleet activity opens on, as from its tab. */
  readonly outcome?: "failed";
}

/** The pages this person's main menu and Admin tabs link to. */
export function useSearchPages(): readonly PageOffer[] {
  const { api } = useServices();
  const { me } = useIdentity();
  const fleets = useQuery(operatedFleetsQuery(api));

  // The menu's items decide this for themselves. A test compares the two.
  const hidden: Partial<Record<WorkPage["id"], boolean>> = {
    inbox: inboxReadDenied(useUnreadCounts().error),
    channels: (fleets.data ?? []).length === 0,
    projectEvidence: !useProjectEvidenceSupport(),
  };

  const work = workPages.filter(({ id }) => hidden[id] !== true);

  return [
    // My issues comes first, so that Enter opens it before anything is typed.
    ...work.filter(({ id }) => id === "myIssues"),
    ...work.filter(({ id }) => id !== "myIssues"),
  ]
    .map(({ to, title }): PageOffer => ({ to, title, context: "" }))
    .concat(
      adminPages(me).map((page) => ({
        ...page,
        context: "Admin",
        // The address names what is on the page, such as document types.
        names: [page.tab, page.to.replace("/admin/", "").replaceAll("-", " ")],
      })),
    );
}
