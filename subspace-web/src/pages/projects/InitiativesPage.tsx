import { Link, getRouteApi } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { InitiativeDirectory } from "./InitiativeDirectory.tsx";

const route = getRouteApi("/_shell/initiatives/");

export function InitiativesPage() {
  const { me } = useIdentity();
  const { create } = route.useSearch();
  const canCreate = me.isAdmin && me.kind === "human";

  return (
    <>
      <PageHeader
        title="Initiatives"
        actions={
          canCreate && !create ? (
            <Button size="sm" asChild>
              <Link to="/initiatives" search={{ create: true }}>
                <Icon name="plus" />
                New initiative
              </Link>
            </Button>
          ) : null
        }
      />
      <InitiativeDirectory
        newOwner={canCreate && create ? me.userId : undefined}
      />
    </>
  );
}
