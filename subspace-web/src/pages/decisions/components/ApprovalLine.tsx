import { approvalOf } from "@/pages/decisions/answering.ts";
import { RefText } from "@/pages/decisions/kit.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/** "Design approval for PLAT-DOC-4 revision 3." above an approval's answers. */
export function ApprovalLine({
  decision,
}: {
  readonly decision: DecisionDetail;
}) {
  const approval = approvalOf(decision);

  if (!approval) return null;

  const what =
    approval.kind === "design" ? "Design approval" : "Document approval";

  const revision = `revision ${String(approval.target.documentRevision)}`;
  const reference = approval.target.documentReference?.trim() ?? "";

  return (
    <p className="text-[13px] text-muted-foreground">
      {reference === "" ? (
        `${what} for the document ${revision}.`
      ) : (
        <>
          {`${what} for `}
          {/* One tile for the revision, linking to that revision. */}
          <RefText text={`${reference} ${revision}`} />.
        </>
      )}
    </p>
  );
}
