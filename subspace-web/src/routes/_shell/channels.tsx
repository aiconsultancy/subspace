import { createFileRoute, retainSearchParams } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { ChannelsPage } from "@/pages/channels/ChannelsPage.tsx";

interface ChannelsSearch {
  readonly initiative?: string | undefined;
}

export const Route = createFileRoute("/_shell/channels")({
  validateSearch: (search: Record<string, unknown>): ChannelsSearch => ({
    initiative: readString(search["initiative"]),
  }),
  search: { middlewares: [retainSearchParams(["initiative"])] },
  head: () => titleHead("Channels"),
  component: ChannelsPage,
});
