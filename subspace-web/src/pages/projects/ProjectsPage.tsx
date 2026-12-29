import { getRouteApi } from "@tanstack/react-router";

import { InitiativeView } from "./InitiativeView.tsx";
import { ProjectListView } from "./ProjectListView.tsx";
import { ArchivedInitiatives } from "./initiative-settings/ArchivedInitiatives.tsx";

const route = getRouteApi("/_shell/projects/");

/**
 * `/projects`: every project the person can see, or with `?initiative=`
 * one initiative's projects, sub-initiatives and daily updates.
 */
export function ProjectsPage() {
  const { initiative } = route.useSearch();
  const title = route.useLoaderData().title;

  return initiative === undefined ? (
    <>
      <ProjectListView tabTitle={title} />
      <ArchivedInitiatives />
    </>
  ) : (
    <InitiativeView
      key={initiative}
      initiativeId={initiative}
      routeId={route.id}
      tabTitle={title}
    />
  );
}
