import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { AdminTop } from "./AdminTop.tsx";
import { AwaitingAccess } from "./AwaitingAccess.tsx";
import { PeopleDrawers } from "./PeopleDrawers.tsx";
import { PeoplePanel } from "./PeoplePanel.tsx";
import { usePeoplePage } from "./use-people-page.ts";

/**
 * People: everyone who has signed in, what each reaches, and who still
 * waits for an initiative. Administrators are shown, not changed.
 */
export function PeoplePage() {
  const page = usePeoplePage();
  const ready = page.failure === null && page.loaded;

  return (
    <>
      <PageHeader
        title="People"
        description="Everyone who has signed in, and what they can reach."
        width="narrow"
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!page.loaded}
            onClick={page.handleExport}
          >
            Export
          </Button>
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

        {page.failure === null && !page.loaded ? (
          <Skeleton variant="rows" count={6} label="Loading people" />
        ) : null}

        {ready && page.served ? (
          <AwaitingAccess
            people={page.waiting}
            hidden={page.hidden}
            onGive={page.handleGive}
            onDismiss={(person) => {
              page.dismissed.dismiss(person.id);
            }}
            onShowAgain={page.dismissed.handleShowAgain}
          />
        ) : null}

        {ready ? <PeoplePanel page={page} /> : null}
      </div>

      <PeopleDrawers page={page} />
    </>
  );
}
