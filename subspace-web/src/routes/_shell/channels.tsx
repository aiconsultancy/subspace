import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ChannelsPage } from "@/pages/channels/ChannelsPage.tsx";

export const Route = createFileRoute("/_shell/channels")({
  head: () => titleHead("Channels"),
  component: ChannelsPage,
});
