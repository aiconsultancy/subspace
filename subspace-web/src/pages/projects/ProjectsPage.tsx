import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";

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
  const [archives, setArchives] = useState(false);

  return initiative === undefined ? (
    <>
      <ProjectListView tabTitle={title} />
      <Button
        type="button"
        className="mt-4"
        size="sm"
        variant="outline"
        aria-expanded={archives}
        onClick={() => {
          setArchives(!archives);
        }}
      >
        Archived initiatives
      </Button>
      {archives ? <ArchivedInitiatives /> : null}
    </>
  ) : (
    <InitiativeView
      key={initiative}
      initiativeId={initiative}
      tabTitle={title}
    />
  );
}
