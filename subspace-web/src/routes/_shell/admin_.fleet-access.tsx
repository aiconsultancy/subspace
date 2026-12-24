import { createFileRoute, notFound } from "@tanstack/react-router";

import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { cachedIdentity } from "@/integrations/identity/queries.ts";
import { readString } from "@/lib/search-params.ts";
import { titleHead } from "@/lib/page-title.ts";
import { FleetAccessPage } from "@/pages/admin/FleetAccessPage.tsx";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";

/** Fleet access is also available to fleet administrators and members. */
export const Route = createFileRoute("/_shell/admin_/fleet-access")({
  validateSearch: (
    search: Readonly<Record<string, unknown>>,
  ): { subject?: string | undefined; fleet?: string | undefined } => ({
    subject: readString(search["subject"]),
    fleet: readString(search["fleet"]),
  }),
  beforeLoad: ({ context }) => {
    const identity = cachedIdentity(context.queryClient);

    if (identity === undefined || !supportsFleetAccess(identity.me))
      throw notFound();
  },
  head: ({ match }) =>
    titleHead(match.status === "notFound" ? "Page not found" : "Fleet access"),
  notFoundComponent: NotFoundPage,
  component: FleetAccessPage,
});
