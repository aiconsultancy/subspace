import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { ChannelPage } from "@/pages/channels/ChannelPage.tsx";

export const Route = createFileRoute("/_shell/channels/$fleet/$channel")({
  validateSearch: (
    search: Readonly<Record<string, unknown>>,
  ): { tab?: string | undefined } => ({ tab: readString(search["tab"]) }),
  head: () => titleHead("Channels"),
  component: ChannelPage,
});
