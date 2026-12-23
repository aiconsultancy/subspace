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

interface InitiativeViewProps {
  readonly initiativeId: string;
  readonly tabTitle: string;
}

/**
 * `/projects?initiative=<id>`: one initiative's projects, its
 * sub-initiatives and its daily updates. An initiative the person cannot
 * read looks the same as one that does not exist.
 */
export function InitiativeView({
  initiativeId,
  tabTitle,
}: InitiativeViewProps) {
  const identity = useIdentity();
  const page = useInitiativePage(initiativeId, tabTitle);

  const scoped = identity.me.initiativeAccessMode === "scoped";

  const header = (
    <PageHeader title="Projects" description={listDescription(scoped)} />
  );

  if (page.error)
    return (
      <>
        {header}
        <ProblemState
          error={toApiError(page.error)}
          what="initiative"
          onRetry={page.handleRetry}
        />
      </>
    );

  if (!page.loaded || !page.initiative)
    return (
      <>
        {header}
        <Skeleton variant="block" height={240} label="Loading projects" />
      </>
    );

  return (
    <>
      <RefreshNotice failed={page.refreshFailed} />
      <InitiativeContent
        initiative={page.initiative}
        initiatives={page.initiatives}
        allProjects={page.allProjects}
        projects={page.projects}
        rowProgress={page.rowProgress}
        nameOf={page.nameOf}
        admin={identity.me.isAdmin}
        canManage={canManageInitiative(identity.me, page.initiative)}
        scoped={scoped}
      />
    </>
  );
}
