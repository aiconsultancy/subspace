import { Callout } from "@/components/patterns/Callout.tsx";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { ProjectsTable } from "./components/ProjectsTable.tsx";
import { listDescription } from "./initiative-view.ts";
import { useProjectList } from "./use-project-list.ts";

interface ProjectListViewProps {
  readonly tabTitle: string;
}

/** `/projects`: the projects of every initiative the person can see. */
export function ProjectListView({ tabTitle }: ProjectListViewProps) {
  const list = useProjectList(tabTitle);
  const { directory } = list;

  const header = (
    <PageHeader
      title="Projects"
      description={listDescription(list.scoped)}
      width="full"
    />
  );

  if (directory.data === undefined && directory.error)
    return (
      <>
        {header}
        <ProblemState
          error={toApiError(directory.error)}
          what="initiative"
          onRetry={() => {
            void directory.refetch();
          }}
        />
      </>
    );

  if (list.loading)
    return (
      <>
        {header}
        <Skeleton variant="block" height={240} label="Loading projects" />
      </>
    );

  return (
    <>
      {header}
      {list.scopeNote === null ? null : (
        <Callout tone="info" className="mb-4">
          {list.scopeNote}
        </Callout>
      )}
      {list.projects.length === 0 ? (
        <EmptyState framed level={3} heading="No projects yet">
          There are no projects in the initiatives you can see.
        </EmptyState>
      ) : (
        <ProjectsTable
          projects={list.projects}
          initiativeName={list.initiativeName}
          progress={list.rowProgress}
        />
      )}
    </>
  );
}
