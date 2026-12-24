import { Link } from "@tanstack/react-router";

import { Button } from "@/components/ui/button.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function SettingsHeader({ project }: { readonly project: Project }) {
  const { me } = useIdentity();

  return (
    <PageHeader
      title="Project settings"
      description={`${project.key} · ${project.name}`}
      width="narrow"
      actions={
        <>
          <Button asChild size="sm" variant="outline">
            <Link
              to="/projects/$projectKey"
              params={{ projectKey: project.key }}
            >
              Overview
            </Link>
          </Button>
          {me.isAdmin && project.initiativeId ? (
            <Button asChild size="sm" variant="outline">
              <Link
                to="/admin/access"
                search={{ initiative: project.initiativeId }}
              >
                Initiative access
              </Link>
            </Button>
          ) : null}
          {me.isAdmin &&
          project.access?.canManageMembers &&
          me.features.includes("projectMembershipRoles") ? (
            <Button asChild size="sm" variant="outline">
              <Link to="/admin/people" search={{ project: project.id }}>
                Project access
              </Link>
            </Button>
          ) : null}
        </>
      }
    />
  );
}
