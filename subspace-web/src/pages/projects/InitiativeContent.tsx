import { EmptyState } from "@/components/patterns/EmptyState.tsx";

import { DailyUpdates } from "./components/DailyUpdates.tsx";
import { InitiativeCrumbs } from "./components/InitiativeCrumbs.tsx";
import { ProjectsTable } from "./components/ProjectsTable.tsx";
import { RoleLine } from "./components/RoleLine.tsx";
import { SubInitiatives } from "./components/SubInitiatives.tsx";
import { InitiativeHeader } from "./initiative-settings/InitiativeHeader.tsx";

import type {
  Initiative,
  InitiativeDetail,
} from "@/integrations/initiatives/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { RowProgress } from "./components/IssuesCell.tsx";

export interface InitiativeContentProps {
  readonly initiative: InitiativeDetail;
  readonly initiatives: readonly Initiative[];
  /** Every readable project, to count sub-initiatives' projects. */
  readonly allProjects: readonly Project[];
  /** This initiative's own projects. */
  readonly projects: readonly Project[];
  readonly rowProgress: (projectKey: string) => RowProgress;
  readonly nameOf: (id: string) => string | undefined;
  /** Administrators see no role line or role suffixes. */
  readonly me: Parameters<typeof InitiativeHeader>[0]["me"];
}

/** The initiative page once its initiative and projects have loaded. */
export function InitiativeContent({
  initiative,
  initiatives,
  allProjects,
  projects,
  rowProgress,
  nameOf,
  me,
}: InitiativeContentProps) {
  const admin = me.isAdmin;

  return (
    <>
      <InitiativeHeader initiative={initiative} me={me} />
      <InitiativeCrumbs initiative={initiative} nameOf={nameOf} />
      {admin ? null : <RoleLine initiative={initiative} nameOf={nameOf} />}
      {projects.length === 0 ? (
        <EmptyState framed level={3} heading="No projects yet">
          {`Projects added to ${initiative.name} appear here.`}
        </EmptyState>
      ) : (
        <ProjectsTable
          projects={projects}
          initiativeName={(id) => (id === null ? undefined : nameOf(id))}
          progress={rowProgress}
        />
      )}
      <SubInitiatives
        parent={initiative}
        initiatives={initiatives}
        projects={allProjects}
        showRoles={!admin}
      />
      <DailyUpdates
        initiativeId={initiative.id}
        initiativeName={initiative.name}
      />
    </>
  );
}
