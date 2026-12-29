import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ChannelsIndexPage } from "@/pages/channels/ChannelsIndexPage.tsx";

export const Route = createFileRoute("/_shell/channels/")({
  head: () => titleHead("Channels"),
  component: ChannelsIndexPage,
});
