import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readChannelSearch } from "@/pages/channels/channel-search.ts";
import { ChannelPage } from "@/pages/channels/ChannelPage.tsx";

export const Route = createFileRoute("/_shell/channels/$fleet/$channel")({
  validateSearch: readChannelSearch,
  head: () => titleHead("Channels"),
  component: ChannelPage,
});
