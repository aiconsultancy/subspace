import { ProjectRepositories } from "@/pages/projects/components/ProjectRepositories.tsx";

import { ApprovalSettings } from "./approvals/ApprovalSettings.tsx";
import { ArchiveSettings } from "./ArchiveSettings.tsx";
import { DetailSettings } from "./DetailSettings.tsx";
import { PlacementSettings } from "./PlacementSettings.tsx";
import { PlanningSettings } from "./PlanningSettings.tsx";
import { useSettingsAccess } from "./use-settings-access.ts";
import { SettingsNavigation } from "./SettingsNavigation.tsx";
import { WorkflowSettings } from "./WorkflowSettings.tsx";

import type { Project } from "@/integrations/projects/types.ts";

export function SettingsContent({ project }: { readonly project: Project }) {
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

  return (
    <div
      key={`${project.id}-${String(editable)}`}
      className="flex flex-col gap-4"
    >
      <SettingsNavigation
        editable={editable}
        project={project}
        sections={sections}
      />
      {sections.map(({ id, panel }) => (
        <div
          key={id}
          id={id}
          className="flex flex-col gap-4 scroll-mt-20 max-lg:scroll-mt-32"
        >
          {panel}
        </div>
      ))}
    </div>
  );
}
