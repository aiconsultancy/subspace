import { supportsFleetAccess } from "@/integrations/fleets/support.ts";

import type { Me } from "@/integrations/identity/types.ts";

const pages = [
  { to: "/admin/people", title: "People", tab: "People" },
  { to: "/admin/access", title: "Initiatives and access", tab: "Initiatives" },
  { to: "/admin/fleet-access", title: "Fleet access", tab: "Fleets" },
  {
    to: "/admin/fleet-activity",
    title: "Fleet activity",
    tab: "Fleets",
    // Failures first: the page says so, and how to see the rest.
    outcome: "failed",
  },
  { to: "/admin/document-types", title: "Organisation", tab: "Organisation" },
] as const;

export type AdminPage = (typeof pages)[number];

/**
 * The administration pages to offer this person, in the order of their tabs.
 * The routes and the API decide access; this decides only the links.
 */
export function adminPages(me: Me): readonly AdminPage[] {
  return pages.filter(({ to }) =>
    to === "/admin/fleet-access" ? supportsFleetAccess(me) : me.isAdmin,
  );
}
