import { Callout } from "@/components/patterns/Callout.tsx";
import { ProjectRepositories } from "@/pages/projects/components/ProjectRepositories.tsx";

import { ApprovalSettings } from "./approvals/ApprovalSettings.tsx";
import { ArchiveSettings } from "./ArchiveSettings.tsx";
import { DetailSettings } from "./DetailSettings.tsx";
import { EstimateSettings } from "./EstimateSettings.tsx";
import { PlacementSettings } from "./PlacementSettings.tsx";
import { useSettingsAccess } from "./use-settings-access.ts";
import { WorkflowSettings } from "./WorkflowSettings.tsx";

import type { Project } from "@/integrations/projects/types.ts";

export function SettingsContent({ project }: { readonly project: Project }) {
  const { canAssign, canArchive, editable, initiative, canManageRepositories } =
    useSettingsAccess(project);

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
      {canAssign ? <PlacementSettings project={project} /> : null}
      <DetailSettings project={project} editable={editable} />
      <WorkflowSettings project={project} editable={editable} />
      <div id="estimates">
        <EstimateSettings project={project} editable={editable} />
      </div>
      <ApprovalSettings project={project} editable={editable} />
      {initiative?.fleetIds === undefined ? null : (
        <ProjectRepositories
          initiativeId={initiative.id}
          projectKey={project.key}
          editable={canManageRepositories}
        />
      )}
      {!project.archived && canArchive ? (
        <ArchiveSettings project={project} allowed />
      ) : null}
    </div>
  );
}
