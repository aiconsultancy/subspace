import { Link, getRouteApi } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";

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
  const trigger = useRef<HTMLAnchorElement>(null);
  const wasCreating = useRef(create);

  useLayoutEffect(() => {
    if (wasCreating.current && !create) trigger.current?.focus();
    wasCreating.current = create;
  }, [create]);

  return (
    <>
      <PageHeader
        title="Initiatives"
        actions={
          canCreate && !create ? (
            <Button size="sm" asChild>
              <Link ref={trigger} to="/initiatives" search={{ create: true }}>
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
