import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { FleetActivityPage } from "@/pages/admin/FleetActivityPage.tsx";

export const Route = createFileRoute("/_shell/admin/fleet-activity")({
  head: () => titleHead("Fleet activity"),
  component: FleetActivityPage,
});
