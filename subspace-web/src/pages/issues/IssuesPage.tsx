import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";

const route = getRouteApi("/_shell/issues/");

/** The Issues route, sharing the project work page with Trackers. */
export function IssuesPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  return (
    <ProjectWorkPage
      search={search}
      onSearch={(patch, replace = false) => {
        void navigate({
          search: (previous) => ({ ...previous, ...patch }),
          replace,
        });
      }}
    />
  );
}
