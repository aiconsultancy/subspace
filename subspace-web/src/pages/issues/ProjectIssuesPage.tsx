import { getRouteApi } from "@tanstack/react-router";

import { ProjectWorkPage } from "./ProjectWorkPage.tsx";

const projectRoute = getRouteApi("/_shell/projects/$projectKey/issues");

/** Keep project tabs bound to the project in the path, including when filters change. */
export function ProjectIssuesPage() {
  const search = projectRoute.useSearch();
  const { projectKey } = projectRoute.useParams();
  const navigate = projectRoute.useNavigate();

  return (
    <ProjectWorkPage
      inProject
      search={{ ...search, project: projectKey.trim().toUpperCase() }}
      onSearch={(patch, replace = false) => {
        void navigate({
          search: (previous) => ({ ...previous, ...patch, project: undefined }),
          replace,
        });
      }}
    />
  );
}
