import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";

const route = getRouteApi("/_shell/trackers");

/** The Trackers route, with the project work page locked to trackers. */
export function TrackersPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  return (
    <ProjectWorkPage
      search={search}
      trackersOnly
      onSearch={(patch, replace = false) => {
        void navigate({
          search: (previous) => ({ ...previous, ...patch }),
          replace,
        });
      }}
    />
  );
}
