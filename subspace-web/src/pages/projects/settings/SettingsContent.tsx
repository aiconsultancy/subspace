import { Callout } from "@/components/patterns/Callout.tsx";
import { ProjectRepositories } from "@/pages/projects/components/ProjectRepositories.tsx";
import { canEditWorkIn } from "@/integrations/issues/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";

import { ArchiveSettings } from "./ArchiveSettings.tsx";
import { DetailSettings } from "./DetailSettings.tsx";
import { EstimateSettings } from "./EstimateSettings.tsx";
import { WorkflowSettings } from "./WorkflowSettings.tsx";

import type { Project } from "@/integrations/projects/types.ts";

export function SettingsContent({ project }: { readonly project: Project }) {
  const identity = useIdentity();
  const { me } = identity;
  const initiatives = useInitiatives();

  const initiative = initiatives.data?.find(
    (item) => item.id === project.initiativeId,
  );

  const lead = me.userId === project.leadId && me.kind === "human";

  const editable =
    !project.archived &&
    (project.access?.canManageSettings ??
      ((me.isAdmin || lead) && canEditWorkIn(identity, project)));

  // Archived projects advertise no edit capabilities. Recovery follows the archive endpoint's separate rules.
  const canArchive =
    (me.isAdmin || (lead && me.initiativeAccessMode === "organisation")) &&
    (editable || project.archived);

  return (
    <div
      key={`${project.id}-${String(editable)}`}
      className="flex flex-col gap-4"
    >
      {project.archived ? (
        <ArchiveSettings project={project} allowed={canArchive} />
      ) : null}
      {!editable && !project.archived ? (
        <Callout tone="info">
          You can read these settings. Only the project lead with edit access or
          an administrator can change them.
        </Callout>
      ) : null}
      <DetailSettings project={project} editable={editable} />
      <WorkflowSettings project={project} editable={editable} />
      <div id="estimates">
        <EstimateSettings project={project} editable={editable} />
      </div>
      {initiative?.fleetIds === undefined ? null : (
        <ProjectRepositories
          initiativeId={initiative.id}
          projectKey={project.key}
          editable={editable && me.isAdmin}
        />
      )}
      {!project.archived && canArchive ? (
        <ArchiveSettings project={project} allowed />
      ) : null}
    </div>
  );
}
