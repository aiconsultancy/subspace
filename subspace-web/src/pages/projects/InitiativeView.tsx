import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { InitiativeContent } from "./InitiativeContent.tsx";
import { listDescription } from "./initiative-view.ts";
import { InitiativeDraftScope } from "./initiative-settings/InitiativeDraftScope.tsx";
import { canManageInitiative } from "./initiative-settings/permissions.ts";
import { useInitiativePage } from "./use-initiative-page.ts";
import type { InitiativeRoute } from "./use-initiative-page.ts";

interface InitiativeViewProps {
  readonly initiativeId: string;
  readonly routeId: InitiativeRoute;
  readonly tabTitle: string;
}

/**
 * One initiative's projects, its
 * sub-initiatives and its daily updates. An initiative the person cannot
 * read looks the same as one that does not exist.
 */
export function InitiativeView({
  initiativeId,
  routeId,
  tabTitle,
}: InitiativeViewProps) {
  const { me } = useIdentity();
  const page = useInitiativePage(initiativeId, routeId, tabTitle);

  const scoped = me.initiativeAccessMode === "scoped";

  const canManage =
    page.initiative !== undefined && canManageInitiative(me, page.initiative);

  const denied =
    page.unavailable || (page.initiative !== undefined && !canManage);

  const archived =
    page.initiative?.archived === true ||
    page.initiative?.ancestorArchived === true;

  return (
    <InitiativeDraftScope
      key={`${me.userId}:${initiativeId}`}
      initiativeId={initiativeId}
      denied={denied}
      archived={archived}
    >
      {page.initiative ? (
        <InitiativeContent
          initiative={page.initiative}
          page={page}
          admin={me.isAdmin}
          canManage={canManage}
        />
      ) : (
        <>
          <PageHeader title="Projects" description={listDescription(scoped)} />
          {page.detailError ? (
            <ProblemState
              error={toApiError(page.detailError)}
              what="initiative"
              onRetry={() => {
                void page.retryDetail();
              }}
            />
          ) : (
            <Skeleton variant="block" height={240} label="Loading initiative" />
          )}
        </>
      )}
    </InitiativeDraftScope>
  );
}
