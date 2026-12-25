import { getRouteApi } from "@tanstack/react-router";

import { AccessPage } from "./AccessPage.tsx";
import { ProjectLink } from "./ProjectLink.tsx";

const route = getRouteApi("/_shell/admin/access");

/** Only hand a verified, directly placed project to the People roster. */
export function AccessLinkPage() {
  const { initiative, project } = route.useSearch();

  if (!initiative || !project) return <AccessPage />;

  return <ProjectLink initiative={initiative} project={project} />;
}
