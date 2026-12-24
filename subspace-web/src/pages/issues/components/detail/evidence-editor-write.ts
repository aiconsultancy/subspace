import { removeCachedEvidenceEntry } from "@/integrations/issues/evidence-cache.ts";
import { evidenceWriteUncertain } from "@/integrations/issues/evidence-retry.ts";
import { issueEvidenceFieldNames } from "@/integrations/issues/evidence-fields.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import { toApiError } from "@/lib/api/errors.ts";

import {
  claimUnresolvedAdd,
  settleUnresolvedAdd,
  unresolvedAdd,
} from "./evidence-add-attempts.ts";

import type { Services } from "@/app/services.ts";
import type { AddAttempt } from "@/integrations/issues/evidence-retry.ts";
import type { IssueEvidenceField } from "@/integrations/issues/evidence-fields.ts";
import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";
import type { StagedFile } from "@/pages/issues/components/files/use-pending-issue-files.ts";

/**
 * The editor's next write. Fields are editable while editing or recovering a removed entry,
 * and locked while a write is in flight or a keyed Add must be retried with the same key.
 */
export type EditorWrite =
  | { readonly kind: "edit" }
  | { readonly kind: "recover" }
  | {
      readonly kind: "submit";
      readonly attempt: AddAttempt | null;
      readonly from: "edit" | "recover" | "retry";
    }
  | { readonly kind: "retry"; readonly attempt: AddAttempt };

export type EvidenceDraft = Partial<Record<IssueEvidenceField, string>>;

/** The attempt a locked write shows, if any. */
export const shownAttempt = (write: EditorWrite) =>
  write.kind === "submit" || write.kind === "retry" ? write.attempt : null;

export const draftOf = (attempt: AddAttempt): EvidenceDraft =>
  Object.fromEntries(
    issueEvidenceFieldNames.map((field) => [field, attempt[field] ?? ""]),
  );

/** A new entry's form takes over an Add left unresolved for this issue. */
export function initialWrite(
  services: Services,
  issueId: string,
  entry: IssueEvidence | undefined,
): EditorWrite {
  const held =
    entry === undefined ? unresolvedAdd(services, issueId) : undefined;

  return held === undefined
    ? { kind: "edit" }
    : { kind: "retry", attempt: held.attempt };
}

/** The screenshots staged with an unresolved Add, for a new entry's form to show again. */
export const heldScreenshots = (
  services: Services,
  issueId: string,
  entry: IssueEvidence | undefined,
) =>
  entry === undefined ? unresolvedAdd(services, issueId)?.staged : undefined;

/**
 * Keeps an Add until its outcome is known, even if its form closes first. False when the
 * issue has another unresolved Add, which this one must not replace.
 */
export const claimAdd = (
  services: Services,
  issueId: string,
  attempt: AddAttempt,
  staged: readonly StagedFile[],
) => claimUnresolvedAdd(services, issueId, { attempt, staged });

/** Why an Add is not sent while the issue has another unresolved Add. */
export const busyProblem =
  "Another evidence entry for this issue may already be saved. Open Add evidence and retry it first.";

/**
 * Settles a saved Add. False when another form already settled the same attempt and sent
 * its screenshots.
 */
export const settleSavedAdd = (
  services: Services,
  issueId: string,
  attempt: AddAttempt | null,
) =>
  attempt === null ||
  settleUnresolvedAdd(services, issueId, attempt.idempotencyKey);

interface FailedWrite {
  readonly attempt: AddAttempt | null;
  readonly current: IssueEvidence | undefined;
  readonly from: "edit" | "recover" | "retry";
}

interface FailureOutcome {
  readonly write: EditorWrite;
  /** The fields to edit again, when a locked attempt's values unlock. */
  readonly draft: EvidenceDraft | null;
  /** The failure to explain beside the form, unless the write state says it all. */
  readonly failure: ApiError | null;
}

/**
 * What a failed write leaves the editor doing. An uncertain Add keeps its key for Retry. Any
 * other answer is definitive: the attempt is settled, the next Add needs a new key, and the
 * fields unlock with the draft as it was. A typed answer that the entry has gone marks it
 * removed at once, without waiting for a complete list read.
 */
export function afterFailedWrite(
  services: Services,
  issueId: string,
  { attempt, current, from }: FailedWrite,
  error: unknown,
): FailureOutcome {
  const failure = toApiError(error);

  if (attempt !== null && evidenceWriteUncertain(failure))
    return { write: { kind: "retry", attempt }, draft: null, failure: null };

  if (attempt !== null)
    settleUnresolvedAdd(services, issueId, attempt.idempotencyKey);

  const draft = attempt === null ? null : draftOf(attempt);

  if (attempt !== null && failure.kind === "evidenceRemoved")
    return { write: { kind: "recover" }, draft, failure: null };

  if (current !== undefined && failure.kind === "evidenceNotFound") {
    removeCachedEvidenceEntry(services, issueId, current.id);

    return { write: { kind: "recover" }, draft, failure: null };
  }

  return {
    write: { kind: from === "recover" ? "recover" : "edit" },
    draft,
    failure,
  };
}

const fieldMap = Object.fromEntries(
  issueEvidenceFieldNames.map((field) => [field, field] as const),
);

export function evidenceWriteProblem(failure: ApiError) {
  const { fields, others } = splitFieldErrors(failure, fieldMap);

  return {
    fields,
    message:
      others.join(" ") ||
      (Object.keys(fields).length === 0
        ? writeProblem(failure, "evidence")
        : null),
  };
}
