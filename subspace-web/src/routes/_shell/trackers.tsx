import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { TrackersPage } from "@/pages/issues/TrackersPage.tsx";
import { readIssuesSearch } from "@/pages/issues/issue-search.ts";

function readTrackersSearch(search: Record<string, unknown>) {
  return readIssuesSearch({ ...search, type: undefined });
}

export const Route = createFileRoute("/_shell/trackers")({
  head: () => titleHead("Trackers"),
  validateSearch: readTrackersSearch,
  search: {
    middlewares: [
      ({ search, next }) => readTrackersSearch({ ...next(search) }),
    ],
  },
  component: TrackersPage,
});
