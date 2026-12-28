import { useMemo } from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";

import { GrantDrawer } from "./GrantDrawer.tsx";
import { PersonAccessDrawer } from "./PersonAccessDrawer.tsx";

import type { PeoplePageState } from "./use-people-page.ts";

/** The People page's two drawers: Give access and Change. */
export function PeopleDrawers({ page }: { readonly page: PeoplePageState }) {
  const { grant, change } = page;
  const { sessionResets } = useServices();
  const session = useMemo(() => sessionResets.scope(), [sessionResets]);

  return (
    <>
      {grant === null ? null : (
        <GrantDrawer
          key={grant.key}
          open={grant.open}
          onOpenChange={(open) => {
            if (!open) page.handleCloseGrant();
          }}
          people={page.candidates}
          initiatives={page.byName}
          fixedPerson={grant.person}
          onGranted={page.handleGranted}
          onStale={page.handleRetry}
          onCloseAutoFocus={page.handleGrantClosed}
        />
      )}
      {change === null ? null : (
        <PersonAccessDrawer
          key={change.key}
          open={change.open}
          onOpenChange={(open) => {
            if (!open) page.handleCloseChange();
          }}
          person={change.person}
          initialProjectId={page.projectId}
          initiatives={page.initiatives}
          onChanged={page.handleChanged}
          onRefused={(message) => {
            if (session.current) toast.error(message);
          }}
          onCloseAutoFocus={page.handleChangeClosed}
        />
      )}
    </>
  );
}
