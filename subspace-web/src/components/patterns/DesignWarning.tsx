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
  const revised = pinned.revision > target.documentRevision;
  const changed = pinned.archived || revised;

  const newer = designs.find(
    (item) =>
      !item.archived &&
      item.id !== pinned.id &&
      Date.parse(item.updatedAt) > Date.parse(pinned.updatedAt),
  );

  // The pinned gallery already describes changes to this document.
  if (!newer && (!decision || !changed)) return null;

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
      {decision && pinned.archived ? "This design is archived. " : null}
      {decision && !pinned.archived && revised
        ? "This revision has been replaced. "
        : null}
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
          {pending && !changed
            ? "Approving the earlier design can unblock frontend work."
            : null}
        </>
      ) : null}
    </Callout>
  );
}
