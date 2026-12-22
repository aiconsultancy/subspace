import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  panelClass,
  panelHeadingClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { useAssignable } from "@/integrations/people/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import type { DocumentPageState } from "@/pages/documents/use-document-page.ts";
import type { RevisionApprovalEvidence } from "@/integrations/documents/types.ts";

const statusLabel = {
  proposed: "Awaiting an answer",
  accepted: "Accepted",
  rejected: "Rejected",
  superseded: "Superseded",
  withdrawn: "Withdrawn",
} satisfies Record<RevisionApprovalEvidence["currentStatus"], string>;

interface ApprovalHistoryProps {
  readonly shown: number;
  readonly history: DocumentPageState["history"];
  readonly projectKey: string | null;
}

/** Recorded decision outcomes for the selected revision. */
export function ApprovalHistory({
  shown,
  history,
  projectKey,
}: ApprovalHistoryProps) {
  const items = unlessGone(history.data, history.error);

  const authors = useAssignable(
    projectKey,
    items?.some((item) => item.outcomes.length > 0) === true,
  );

  const people = unlessGone(authors.data, authors.error);

  return (
    <section aria-labelledby="approval-history" className={panelClass}>
      <h3 id="approval-history" className={panelHeadingClass}>
        Human approval history · revision {shown}
      </h3>
      {items === undefined ? (
        history.isError ? (
          <p className="mt-2 text-muted-foreground">
            Approval history is unavailable for this revision.
          </p>
        ) : (
          <Skeleton count={1} label="Loading approval history" />
        )
      ) : (
        <>
          <RefreshNotice failed={history.isRefetchError} />
          {items.length === 0 ? (
            <p className="mt-2 text-muted-foreground">
              No human approval history for this revision.
            </p>
          ) : (
            <ul className="mt-2 list-none divide-y divide-line">
              {items.map((item) => (
                <li key={item.decisionId} className="py-2">
                  <Link
                    to="/decisions/$decisionId"
                    params={{ decisionId: item.identifier }}
                    className={textLinkClass}
                  >
                    {item.identifier}
                  </Link>
                  {` · ${statusLabel[item.currentStatus]}`}
                  {item.outcomes.length === 0 ? (
                    <p className="mt-1 text-muted-foreground">
                      No answer recorded.
                    </p>
                  ) : (
                    <ol className="mt-2 list-none space-y-3">
                      {item.outcomes.map((outcome) => {
                        const person = people?.find(
                          (candidate) =>
                            candidate.id === outcome.answeredByUserId,
                        );

                        return (
                          <li
                            key={`${outcome.answer}-${outcome.answeredAt}-${outcome.answeredByUserId}`}
                          >
                            <p className="text-[13px] text-muted-foreground">
                              <strong className="text-foreground">
                                {outcome.answer === "approved"
                                  ? "Approval recorded"
                                  : "Requested changes"}
                              </strong>
                              {person === undefined
                                ? ""
                                : ` · ${person.displayName}`}
                              {" · "}
                              <DateText
                                format="datetime"
                                value={outcome.answeredAt}
                              />
                            </p>
                            {outcome.approvalProgress === null ? null : (
                              <p className="mt-1 text-[13px] text-muted-foreground">
                                {outcome.approvalProgress.approvedBy.length} of{" "}
                                {outcome.approvalProgress.approvers.length}{" "}
                                approvers voted to approve
                              </p>
                            )}
                            {outcome.answerNotes && (
                              <p className="mt-1 whitespace-pre-wrap">
                                {outcome.answerNotes}
                              </p>
                            )}
                            {outcome.revisionNotes && (
                              <p className="mt-1 whitespace-pre-wrap">
                                {outcome.revisionNotes}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
