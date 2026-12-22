import {
  panelClass,
  panelHeadingClass,
} from "@/components/patterns/classes.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";

import { reviewHeadline } from "@/pages/documents/document-view.ts";
import { ApprovalHistory } from "./ApprovalHistory.tsx";
import { ApprovalLine } from "./ApprovalLine.tsx";
import { RequiredReviews } from "./RequiredReviews.tsx";

import type { DocumentPageState } from "@/pages/documents/use-document-page.ts";

export interface ReviewPanelProps {
  readonly reference: string;
  readonly shown: number;
  readonly latest: number;
  readonly review: DocumentPageState["review"];
  readonly approvals: DocumentPageState["approvals"];
  readonly history: DocumentPageState["history"];
  readonly projectKey: string | null;
}

/** The required reviews of the revision on screen and, on the latest, its approval. */
export function ReviewPanel({
  reference,
  shown,
  latest,
  review,
  approvals,
  history,
  projectKey,
}: ReviewPanelProps) {
  const status = unlessGone(review.data, review.error);

  // The answer must be for the revision on screen.
  const matches =
    status !== undefined &&
    (status.documentRevision ?? Number(status.revision)) === shown;

  const pending = review.isError ? (
    <p className="mt-2 text-muted-foreground">
      The review status for revision {shown} did not load.
    </p>
  ) : (
    <div className="mt-2">
      <Skeleton count={1} label="Loading the review status" />
    </div>
  );

  return (
    <>
      <section aria-labelledby="document-reviews" className={panelClass}>
        <h3 id="document-reviews" className={panelHeadingClass}>
          Reviews and approval
        </h3>
        {matches ? (
          <>
            <p className="mt-2 flex items-center gap-2">
              <StateIcon
                type={status.allMet ? "completed" : "unstarted"}
                name={status.allMet ? "Done" : "Todo"}
              />
              {reviewHeadline(status, shown)}
            </p>
            <RequiredReviews requirements={status.requirements} />
          </>
        ) : (
          pending
        )}
        {shown === latest ? (
          <ApprovalLine
            reference={reference}
            revision={shown}
            status={unlessGone(approvals.data, approvals.error)}
          />
        ) : null}
      </section>
      <ApprovalHistory
        shown={shown}
        history={history}
        projectKey={projectKey}
      />
    </>
  );
}
