import { toApiError } from "@/lib/api/errors.ts";

import type { issueEvidenceFieldNames } from "./evidence-fields.ts";
import type { AddIssueEvidence } from "./types.ts";

export type EvidenceFields = Required<
  Pick<AddIssueEvidence, (typeof issueEvidenceFieldNames)[number]>
>;

export type AddAttempt = Readonly<
  EvidenceFields & Pick<AddIssueEvidence, "idempotencyKey">
>;

export function evidenceWriteUncertain(error: unknown) {
  const { kind, status } = toApiError(error);

  return (
    kind === "network" ||
    (kind === "unknown" && status === 0) ||
    status === 408 ||
    status >= 500
  );
}
