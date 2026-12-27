import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";
import { useWorkSearch } from "./use-work-search.ts";

const route = getRouteApi("/_shell/trackers");

/** The Trackers route, with the project work page locked to trackers. */
export function TrackersPage() {
  const search = route.useSearch();
  const changeSearch = useWorkSearch("/trackers");

  return (
    <ProjectWorkPage search={search} trackersOnly onSearch={changeSearch} />
  );
}
