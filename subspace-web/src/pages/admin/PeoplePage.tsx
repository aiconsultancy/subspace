import { usePeopleProject } from "./use-project-access-view.ts";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { AdminTop } from "./AdminTop.tsx";
import { PeopleActions } from "./PeopleActions.tsx";
import { PeopleDrawers } from "./PeopleDrawers.tsx";
import { PeoplePanel } from "./PeoplePanel.tsx";
import { usePeoplePage } from "./use-people-page.ts";

/**
 * People: everyone who has signed in, what each reaches, and who still
 * waits for an initiative. Administrators are shown, not changed.
 */
export function PeoplePage() {
  const { projectId, canInspect, selectProject, loading, unavailable } =
    usePeopleProject();

  const page = usePeoplePage(projectId, canInspect, selectProject);
  const ready = page.failure === null && page.loaded && !loading;

  return (
    <>
      <PageHeader
        title="People"
        description="Everyone who has signed in, and what they can reach."
        width="narrow"
        actions={
          <PeopleActions canExport={page.loaded} onExport={page.handleExport} />
        }
      />

      <div className="flex flex-col gap-4">
        <AdminTop
          notice={
            page.notice === null ? null : { tone: "success", text: page.notice }
          }
          noticeRef={page.noticeRef}
        />

        {page.failure === null ? null : (
          <ProblemState
            error={toApiError(page.failure)}
            what="page"
            onRetry={page.handleRetry}
          />
        )}

        {page.failure === null && !ready ? (
          <Skeleton variant="rows" count={6} label="Loading people" />
        ) : null}

        {ready && unavailable ? (
          <output>
            The requested project is unavailable. Showing all people.
          </output>
        ) : null}
        {ready ? <PeoplePanel page={page} /> : null}
      </div>

      <PeopleDrawers page={page} />
    </>
  );
}
