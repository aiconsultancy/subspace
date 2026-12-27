import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { ChannelPage } from "@/pages/channels/ChannelPage.tsx";

export const Route = createFileRoute("/_shell/channels/$fleet/$channel")({
  validateSearch: (
    search: Readonly<Record<string, unknown>>,
  ): {
    tab?: string | undefined;
    /** What is open beside the channel: `thread` or `people`. */
    details?: string | undefined;
    /** The ID of the first message of the open thread. */
    thread?: string | undefined;
    /** The ID of a message to go to. */
    message?: string | undefined;
  } => ({
    tab: readString(search["tab"]),
    details: readString(search["details"]),
    thread: readString(search["thread"]),
    message: readString(search["message"]),
  }),
  head: () => titleHead("Channels"),
  component: ChannelPage,
});
