import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";
import { useChangeWorkSearch } from "./use-change-work-search.ts";

const route = getRouteApi("/_shell/issues/");

/** The Issues route, sharing the project work page with Trackers. */
export function IssuesPage() {
  const search = route.useSearch();
  const changeSearch = useChangeWorkSearch("/issues");

  return <ProjectWorkPage search={search} onSearch={changeSearch} />;
}
