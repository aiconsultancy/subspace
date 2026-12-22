import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { TrackersPage } from "@/pages/issues/TrackersPage.tsx";
import { readIssuesSearch } from "@/pages/issues/issue-search.ts";

function readTrackersSearch(search: Parameters<typeof readIssuesSearch>[0]) {
  return readIssuesSearch(search, true);
}

export const Route = createFileRoute("/_shell/trackers")({
  head: () => titleHead("Trackers"),
  validateSearch: readTrackersSearch,
  search: {
    middlewares: [({ search, next }) => readTrackersSearch(next(search))],
  },
  component: TrackersPage,
});
