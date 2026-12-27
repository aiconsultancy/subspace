import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";
import { useWorkSearch } from "./use-work-search.ts";

const route = getRouteApi("/_shell/issues/");

/** The Issues route, sharing the project work page with Trackers. */
export function IssuesPage() {
  const search = route.useSearch();
  const changeSearch = useWorkSearch("/issues");

  return <ProjectWorkPage search={search} onSearch={changeSearch} />;
}
