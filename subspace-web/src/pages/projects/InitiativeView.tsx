import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { InitiativeContent } from "./InitiativeContent.tsx";
import { listDescription } from "./initiative-view.ts";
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
  const identity = useIdentity();
  const page = useInitiativePage(initiativeId, routeId, tabTitle);

  const scoped = identity.me.initiativeAccessMode === "scoped";

  const header = (
    <PageHeader title="Projects" description={listDescription(scoped)} />
  );

  if (page.detailError)
    return (
      <>
        {header}
        <ProblemState
          error={toApiError(page.detailError)}
          what="initiative"
          onRetry={() => {
            void page.retryDetail();
          }}
        />
      </>
    );

  if (!page.initiative)
    return (
      <>
        {header}
        <Skeleton variant="block" height={240} label="Loading initiative" />
      </>
    );

  return (
    <>
      <RefreshNotice failed={page.refreshFailed} />
      <InitiativeContent
        initiative={page.initiative}
        page={page}
        admin={identity.me.isAdmin}
        canManage={canManageInitiative(identity.me, page.initiative)}
      />
    </>
  );
}
