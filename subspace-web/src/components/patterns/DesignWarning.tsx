import { Link } from "@tanstack/react-router";

import { Callout } from "./Callout.tsx";
import { textLinkClass } from "./classes.ts";

import type { ApprovalTarget } from "@/integrations/decisions/types.ts";
import type { IssueDesign } from "@/integrations/issues/types.ts";

interface DesignWarningProps {
  readonly designs: readonly IssueDesign[];
  readonly target: ApprovalTarget;
  readonly pending: boolean;
  /** Link back to the proposal when reading from its issue. */
  readonly decision?: string;
}

function replacementNote(pinned: IssueDesign, revision: number) {
  if (pinned.archived) return "This design is archived. ";

  if (pinned.revision > revision) return "This revision has been replaced. ";

  return null;
}

/** A different design never moves an approval. A revision or archive of
 * the target itself prevents approval, so do not suggest it can unblock work. */
export function DesignWarning({
  designs,
  target,
  pending,
  decision,
}: DesignWarningProps) {
  const pinned = designs.find(
    (item) => item.id === target.documentId && item.issueId === target.issueId,
  );

  if (!pinned || pinned.revision < target.documentRevision) return null;
  const replacement = replacementNote(pinned, target.documentRevision);

  const newer = designs.find(
    (item) =>
      !item.archived &&
      item.id !== pinned.id &&
      Date.parse(item.updatedAt) > Date.parse(pinned.updatedAt),
  );

  // The pinned gallery already describes changes to this document.
  if (!newer && (!decision || !replacement)) return null;

  return (
    <Callout tone={pending ? "warning" : "info"}>
      {decision ? (
        <Link
          className={textLinkClass}
          to="/decisions/$decisionId"
          params={{ decisionId: decision }}
        >
          {decision}
        </Link>
      ) : (
        "This decision"
      )}{" "}
      covers only {pinned.reference} revision {target.documentRevision}.{" "}
      {decision ? replacement : null}
      {newer ? (
        <>
          A newer design is available at{" "}
          <Link
            className={textLinkClass}
            to="/documents/$reference"
            params={{ reference: newer.reference }}
            search={{ revision: newer.revision }}
          >
            {newer.reference} revision {newer.revision}
          </Link>
          .{" "}
          {pending && !replacement
            ? "Approving the earlier design can unblock frontend work."
            : null}
        </>
      ) : null}
    </Callout>
  );
}
