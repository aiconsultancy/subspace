import { ProjectTemplates } from "@/pages/documents/templates/ProjectTemplates.tsx";
import { ProjectRepositories } from "@/pages/projects/components/ProjectRepositories.tsx";

import { ApprovalSettings } from "./approvals/ApprovalSettings.tsx";
import { ArchiveSettings } from "./ArchiveSettings.tsx";
import { DetailSettings } from "./DetailSettings.tsx";
import { PlacementSettings } from "./PlacementSettings.tsx";
import { PlanningSettings } from "./PlanningSettings.tsx";
import { useSettingsAccess } from "./use-settings-access.ts";
import { WorkflowSettings } from "./WorkflowSettings.tsx";

import type { Project } from "@/integrations/projects/types.ts";

/** The sections of a project's settings that apply to it and to the person, in their order. */
export function useSettingsSections(project: Project) {
  const { canAssign, canArchive, editable, initiative, canManageRepositories } =
    useSettingsAccess(project);

  const sections = [
    {
      id: "details",
      label: "Details",
      panel: <DetailSettings project={project} editable={editable} />,
    },
    {
      id: "workflow",
      label: "Workflow",
      panel: <WorkflowSettings project={project} editable={editable} />,
    },
    {
      id: "planning",
      label: "Planning",
      panel: <PlanningSettings project={project} editable={editable} />,
    },
    {
      id: "approvals",
      label: "Approvals",
      panel: <ApprovalSettings project={project} editable={editable} />,
    },
    {
      id: "templates",
      label: "Templates",
      panel: <ProjectTemplates project={project} />,
    },
  ];

  if (canAssign)
    sections.unshift({
      id: "placement",
      label: "Placement",
      panel: <PlacementSettings project={project} />,
    });

  if (initiative?.fleetIds !== undefined)
    sections.push({
      id: "repositories",
      label: "Repositories",
      panel: (
        <ProjectRepositories
          initiativeId={initiative.id}
          projectKey={project.key}
          editable={canManageRepositories}
        />
      ),
    });

  const archive = {
    id: "archive",
    label: "Archive",
    panel: <ArchiveSettings project={project} allowed={canArchive} />,
  };

  if (project.archived) sections.unshift(archive);
  else if (canArchive) sections.push(archive);

  return { editable, sections };
}
