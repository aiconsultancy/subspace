import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { ProjectsTable } from "./components/ProjectsTable.tsx";
import { SubInitiatives } from "./components/SubInitiatives.tsx";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";
import type { useInitiativePage } from "./use-initiative-page.ts";

interface InitiativeProjectsProps {
  readonly initiative: InitiativeDetail;
  readonly page: ReturnType<typeof useInitiativePage>;
  readonly showRoles: boolean;
}

/** The direct projects and sub-initiatives, with their own load and retry states. */
export function InitiativeProjects({
  initiative,
  page,
  showRoles,
}: InitiativeProjectsProps) {
  const { directory, hierarchy, nameOf, projects } = page;

  const missingProjects = directory.error ? (
    <ProblemState
      error={toApiError(directory.error)}
      what="project list"
      onRetry={() => {
        void directory.refetch();
      }}
    />
  ) : (
    <Skeleton variant="block" height={240} label="Loading projects" />
  );

  const projectRows =
    projects.length === 0 ? (
      <EmptyState framed level={3} heading="No projects yet">
        {`Projects added to ${initiative.name} appear here.`}
      </EmptyState>
    ) : (
      <ProjectsTable
        projects={projects}
        initiativeName={(id) => (id === null ? undefined : nameOf(id))}
        progress={page.rowProgress}
      />
    );

  const missingHierarchy = hierarchy.error ? (
    <ProblemState
      error={toApiError(hierarchy.error)}
      what="initiative list"
      onRetry={() => {
        void hierarchy.refetch();
      }}
    />
  ) : (
    <Skeleton variant="block" height={80} label="Loading sub-initiatives" />
  );

  return (
    <>
      {directory.data === undefined ? missingProjects : projectRows}
      {hierarchy.data === undefined ? (
        missingHierarchy
      ) : (
        <SubInitiatives
          parent={initiative}
          initiatives={page.initiatives}
          projects={directory.data}
          showRoles={showRoles}
        />
      )}
    </>
  );
}
