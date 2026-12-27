import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";
import { useChangeWorkSearch } from "./use-change-work-search.ts";

const route = getRouteApi("/_shell/trackers");

/** The Trackers route, with the project work page locked to trackers. */
export function TrackersPage() {
  const search = route.useSearch();
  const changeSearch = useChangeWorkSearch("/trackers");

  return (
    <ProjectWorkPage search={search} trackersOnly onSearch={changeSearch} />
  );
}
