import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";

import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { ProjectIssuesSection } from "./components/ProjectIssuesSection.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { useIssueLayout } from "./use-issue-layout.ts";
import { useListControls } from "./use-list-controls.ts";
import { useProjectIssues } from "./use-project-issues.ts";

const route = getRouteApi("/_shell/issues/");

/** A project's issues, as a list grouped by state or as a board. */
export function IssuesPage() {
  const search = route.useSearch();
  const controls = useListControls();
  const page = useProjectIssues(search, controls);
  const { layout, choose } = useIssueLayout(search.layout);
  // The state a column's + starts New issue in; the header's button uses the default.
  const [startState, setStartState] = useState<string | undefined>();
  const { project } = page;

  return (
    <>
      <PageHeader
        title="Issues"
        width={layout === "board" ? "full" : "wide"}
        description={
          project
            ? `Every issue in ${project.name}, grouped by state.`
            : "Every issue and tracker in a project, grouped by state."
        }
        actions={
          <NewIssueAction
            canCreate={page.canCreate}
            open={controls.creating}
            onOpenChange={(open) => {
              if (open) setStartState(undefined);

              controls.handleCreatingChange(open);
            }}
            projects={page.editable}
            projectKey={project?.key ?? null}
            stateId={startState}
          />
        }
      />
      <div className="flex flex-col gap-4">
        {page.readOnly && project ? (
          <ReadOnlyNote names={[project.name]} />
        ) : null}
        <ProjectIssuesSection
          page={page}
          controls={controls}
          layout={layout}
          onLayoutChange={choose}
          onCreateIn={(state) => {
            setStartState(state.id);
            controls.handleCreatingChange(true);
          }}
        />
      </div>
    </>
  );
}
