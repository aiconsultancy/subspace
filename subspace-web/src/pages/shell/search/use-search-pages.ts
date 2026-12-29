import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";
import {
  inboxReadDenied,
  unreadCountsQuery,
} from "@/integrations/notifications/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { adminPages } from "@/pages/admin/admin-pages.ts";
import { opensNeedsYou } from "@/pages/shell/use-landing-projects.ts";
import {
  initiativeDirectoryPage,
  workPages,
} from "@/pages/shell/work-pages.ts";

import type { Identity } from "@/integrations/identity/identity.ts";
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
  readonly to:
    | WorkPage["to"]
    | typeof initiativeDirectoryPage.to
    | AdminPage["to"];
  /** What Fleet activity opens on, as from its tab. */
  readonly outcome?: "failed";
}

/** Needs you, when it is this person's home, and the pages their main menu and Admin tabs link to. */
export function useSearchPages(identity: Identity): readonly PageOffer[] {
  const { api } = useServices();
  const { me } = identity;

  // The menu reads these two. Reading them again would forget that Inbox was
  // refused, and show it in the menu until the next answer.
  const fleets = useQuery({ ...operatedFleetsQuery(api), enabled: false });
  const unread = useQuery({ ...unreadCountsQuery(api), enabled: false });

  // Home and two menu items decide this for themselves. Tests compare them.
  const hidden: Partial<Record<WorkPage["id"], boolean>> = {
    needsYou: !opensNeedsYou(identity, useProjectDirectory().data),
    inbox: inboxReadDenied(unread.error),
    channels: (fleets.data ?? []).length === 0,
  };

  const work = workPages(me).filter(({ id }) => hidden[id] !== true);

  return [
    // My issues comes first, so that Enter opens it before anything is typed.
    ...work.filter(({ id }) => id === "myIssues"),
    ...work.filter(({ id }) => id !== "myIssues"),
  ]
    .map(({ to, title }): PageOffer => ({ to, title, context: "" }))
    .concat(
      { ...initiativeDirectoryPage, context: "" },
      adminPages(me).map((page) => ({
        ...page,
        context: "Admin",
        // The address names what is on the page, such as document types.
        names: [page.tab, page.to.replace("/admin/", "").replaceAll("-", " ")],
      })),
    );
}
