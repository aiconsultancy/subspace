import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { ProjectPageHeader } from "@/pages/projects/ProjectPageHeader.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";
import { ProjectSelectionProblem } from "@/pages/projects/ProjectSelectionProblem.tsx";

import { CatalogueResults } from "./CatalogueResults.tsx";
import { NewDocumentAction } from "./NewDocumentAction.tsx";
import { useCataloguePage } from "./use-catalogue-page.ts";

const tabs = [
  { id: "project", label: "Project documents" },
  { id: "issue", label: "Issue documents" },
] as const;

export function DocumentCataloguePage() {
  const page = useCataloguePage();
  const { selection, refetch } = page.directory;
  const { project } = page;

  return (
    <>
      <ProjectPageHeader
        current="Documents"
        title="Documents"
        linkedInitiativeId={page.directory.linkedInitiativeId}
        actions={
          selection.status === "selected" ? (
            <NewDocumentAction
              key={selection.project.key}
              search={{
                ...page.returnSearch,
                catalogueTab: page.tab === "issue" ? "issue" : undefined,
              }}
              project={selection.project}
              projects={
                page.inProject ? [selection.project] : selection.projects
              }
            />
          ) : undefined
        }
      />
      <div className="flex flex-col gap-4">
        {selection.status === "selected" || selection.status === "missing" ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {page.inProject ? null : (
              <ProjectSelect
                selection={selection}
                onSelect={page.handleProjectChange}
                className="max-w-full"
              />
            )}
            <ToggleTabs
              label="Document source"
              items={tabs}
              current={page.tab}
              onSelect={page.handleTabChange}
            />
            <UrlSearchBox
              label="Search documents"
              className="w-52 max-w-full sm:ml-auto"
              search={page.search}
              maxLength={200}
            />
          </div>
        ) : null}
        {project === null ? (
          <ProjectSelectionProblem
            selection={selection}
            loading={
              <Skeleton variant="block" height={180} label="Loading projects" />
            }
            onRetry={() => {
              void refetch();
            }}
          />
        ) : (
          <CatalogueResults key={project.key} page={page} project={project} />
        )}
      </div>
    </>
  );
}
