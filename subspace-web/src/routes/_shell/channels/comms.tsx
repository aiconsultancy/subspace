import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { CommsPage } from "@/pages/channels/CommsPage.tsx";

export const Route = createFileRoute("/_shell/channels/comms")({
  head: () => titleHead("Comms"),
  component: CommsPage,
});
