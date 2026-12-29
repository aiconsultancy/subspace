import { GrantDrawer } from "./GrantDrawer.tsx";
import { PersonAccessDrawer } from "./PersonAccessDrawer.tsx";
import { useAskedGrant } from "./use-asked-grant.ts";

import type { PeoplePageState } from "./use-people-page.ts";

/** The People page's two drawers: Give access and Change. */
export function PeopleDrawers({ page }: { readonly page: PeoplePageState }) {
  const { grant, change } = page;

  useAskedGrant(page.loaded, page.handleGiveAnyone);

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
          onCloseAutoFocus={page.handleChangeClosed}
        />
      )}
    </>
  );
}
