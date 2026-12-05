import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { AccessGrid } from "./AccessGrid.tsx";
import { AdminTop } from "./AdminTop.tsx";
import { InitiativeFleetSettings } from "./InitiativeFleetSettings.tsx";
import { GrantDrawer } from "./GrantDrawer.tsx";
import { useAccessPage } from "./use-access-page.ts";

/**
 * Initiatives and access: the initiative tree, and for the selected
 * initiative who reaches it, with which role, and from where.
 */
export function AccessPage() {
  const page = useAccessPage();
  const { initiatives, grant, selected } = page;

  return (
    <>
      <PageHeader
        title="Initiatives and access"
        description="Who can see each initiative’s projects, and whether they can change them."
        width="narrow"
      />

      <div className="flex flex-col gap-4">
        <AdminTop notice={page.notice} noticeRef={page.noticeRef} />

        {initiatives.data === undefined && initiatives.error !== null ? (
          <ProblemState
            error={toApiError(initiatives.error)}
            what="page"
            onRetry={() => {
              void initiatives.refetch();
            }}
          />
        ) : null}

        {initiatives.data === undefined && initiatives.error === null ? (
          <Skeleton variant="rows" count={4} label="Loading initiatives" />
        ) : null}

        {initiatives.data === undefined ? null : <AccessGrid page={page} />}
        {selected?.fleetIds === undefined ? null : (
          <InitiativeFleetSettings key={selected.id} initiative={selected} />
        )}
      </div>

      {grant === null || selected === null ? null : (
        <GrantDrawer
          key={grant.key}
          open={grant.open}
          onOpenChange={(open) => {
            if (!open) page.handleCloseGrant();
          }}
          people={page.addable}
          initiatives={[]}
          fixedPerson={grant.person}
          fixedInitiative={selected}
          roster={page.rosters.roster}
          onGranted={page.handleGranted}
          onStale={page.handleStale}
          onCloseAutoFocus={page.handleGrantClosed}
        />
      )}
    </>
  );
}
