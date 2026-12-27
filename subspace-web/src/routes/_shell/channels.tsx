import { createFileRoute, retainSearchParams } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { ChannelsPage } from "@/pages/channels/ChannelsPage.tsx";

/** The initiative filter stays set from one channel to the next. */
export const Route = createFileRoute("/_shell/channels")({
  validateSearch: (
    search: Readonly<Record<string, unknown>>,
  ): { initiative?: string | undefined } => ({
    initiative: readString(search["initiative"]),
  }),
  search: { middlewares: [retainSearchParams(["initiative"])] },
  head: () => titleHead("Channels"),
  component: ChannelsPage,
});
