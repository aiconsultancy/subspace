import { Link } from "@tanstack/react-router";

import { textLinkClass } from "@/pages/projects/components/panel.ts";

import {
  approvalFor,
  approvalStateLabel,
} from "@/pages/documents/document-view.ts";

import type { HumanApprovalStatus } from "@/integrations/documents/types.ts";

export interface ApprovalLineProps {
  readonly reference: string;
  readonly revision: number;
  readonly status: HumanApprovalStatus | undefined;
}

/** The approval decision the API names for this revision, if any. */
export function ApprovalLine({
  reference,
  revision,
  status,
}: ApprovalLineProps) {
  const approval = approvalFor(status, reference, revision);
  const decision = approval?.decisionReference ?? null;

  if (approval === undefined || decision === null) return null;

  return (
    <p className="mt-3 border-t border-line pt-3">
      Approval decision:{" "}
      <Link
        to="/decisions/$decisionId"
        params={{ decisionId: decision }}
        className={textLinkClass}
      >
        {decision}
      </Link>
      {` · ${approvalStateLabel(approval.status)}`}
    </p>
  );
}
