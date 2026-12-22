import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readBoolean, readString } from "@/lib/search-params.ts";
import { InboxPage } from "@/pages/inbox/InboxPage.tsx";

export const Route = createFileRoute("/_shell/inbox")({
  validateSearch: ({ view, from, important, types }) => ({
    view: readString(view),
    from: readString(from),
    important: readBoolean(important),
    types: readString(types),
  }),
  head: () => titleHead("Inbox"),
  component: InboxPage,
});
