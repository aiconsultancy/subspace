import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { FleetActivityPage } from "@/pages/admin/FleetActivityPage.tsx";

interface ActivitySearch {
  fleet?: string | undefined;
  kind?: string | undefined;
  outcome?: string | undefined;
  repository?: string | undefined;
}

export const Route = createFileRoute("/_shell/admin/fleet-activity")({
  validateSearch: (
    search: Readonly<Record<string, unknown>>,
  ): ActivitySearch => ({
    fleet: readString(search["fleet"]),
    kind: readString(search["kind"]),
    outcome: readString(search["outcome"]),
    repository: readString(search["repository"]),
  }),
  head: () => titleHead("Fleet activity"),
  component: FleetActivityPage,
});
