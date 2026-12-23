import { canEditWorkIn } from "@/integrations/issues/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function useSettingsAccess(project: Project) {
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

  const adminOrLeadInOrganisationMode =
    me.isAdmin || (lead && me.initiativeAccessMode === "organisation");

  return {
    canAssign: editable && me.kind === "human" && adminOrLeadInOrganisationMode,
    // Archived projects advertise no edit capabilities. Recovery follows the archive endpoint's separate rules.
    canArchive: adminOrLeadInOrganisationMode && (editable || project.archived),
    editable,
    initiative,
    canManageRepositories: editable && me.isAdmin,
  };
}
