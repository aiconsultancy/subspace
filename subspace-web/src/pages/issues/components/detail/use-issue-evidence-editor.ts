import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { evidenceWriteUncertain } from "@/integrations/issues/evidence-retry.ts";
import {
  issueEvidenceFieldNames,
  issueEvidenceFieldRules,
} from "@/integrations/issues/evidence-fields.ts";
import { useSaveIssueEvidence } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import {
  screenshotCapacityProblem,
  useEvidenceScreenshots,
} from "./use-evidence-screenshots.ts";
import { useIssueEvidenceConflict } from "./use-issue-evidence-conflict.ts";

import type {
  AddAttempt,
  EvidenceFields,
} from "@/integrations/issues/evidence-retry.ts";
import type { IssueEvidenceField } from "@/integrations/issues/evidence-fields.ts";
import type {
  EditIssueEvidence,
  EvidenceIssue,
  IssueEvidence,
} from "@/integrations/issues/types.ts";
import type { RefObject } from "react";

const fieldMap = Object.fromEntries(
  issueEvidenceFieldNames.map((field) => [field, field] as const),
);

type FieldMessages = Partial<Record<IssueEvidenceField, string | undefined>>;

interface AddRecovery {
  readonly attempt: AddAttempt;
  readonly status: "uncertain" | "removed";
}

export interface IssueEvidenceDraftProps {
  readonly issue: EvidenceIssue;
  readonly entry?: IssueEvidence;
  readonly orphaned?: boolean;
  readonly onClose: () => void;
  readonly onRecover?: (entry: IssueEvidence) => void;
}

/** Holds an evidence draft and keeps it through a failed write. */
export function useIssueEvidenceEditor(
  {
    issue,
    entry,
    orphaned: missing = false,
    onClose,
    onRecover,
  }: IssueEvidenceDraftProps,
  form: RefObject<HTMLFormElement | null>,
) {
  const services = useServices();
  const { sessionResets } = services;
  const [recovery, setRecovery] = useState<AddRecovery | null>(null);
  const fieldsLocked = recovery !== null;

  const [base, setBase] = useState(entry);
  const [createdThenRemoved, setCreatedThenRemoved] = useState(false);

  const orphaned =
    recovery?.status === "removed" ||
    (entry === undefined ? createdThenRemoved : missing);

  const current = orphaned ? undefined : (entry ?? base);

  const [draft, setDraft] = useState<
    Partial<Record<IssueEvidenceField, string>>
  >({});

  const [errors, setErrors] = useState<FieldMessages>({});
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveIssueEvidence(issue);
  const conflict = useIssueEvidenceConflict(issue.id, current);
  const blocked = !orphaned && conflict.blocked;

  const { files, uploads, spaces, hasScreenshot, spacesAfterSave } =
    useEvidenceScreenshots(
      issue,
      current,
      form,
      !save.isPending && !fieldsLocked,
    );

  function valueOf(field: IssueEvidenceField) {
    if (recovery !== null) return recovery.attempt[field] ?? "";

    return draft[field] ?? (conflict.latest ?? base)?.[field] ?? "";
  }

  function change(field: IssueEvidenceField, value: string) {
    if (fieldsLocked) return;

    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  function validatedFields(): EvidenceFields | null {
    const title = valueOf("title").trim();
    const noteText = valueOf("note");
    const note = noteText.trim() ? noteText : null;
    const pullRequestUrl = valueOf("pullRequestUrl").trim() || null;
    const commitSha = valueOf("commitSha").trim().toLowerCase() || null;
    const invalid: FieldMessages = {};

    if (!title) invalid.title = "Say what this evidence shows.";

    if (note === null && files.accepted.length === 0 && !hasScreenshot)
      invalid.note = "Add a note or at least one screenshot.";

    if (!issueEvidenceFieldRules.pullRequestUrl.accepts(pullRequestUrl))
      invalid.pullRequestUrl = issueEvidenceFieldRules.pullRequestUrl.message;

    if (!issueEvidenceFieldRules.commitSha.accepts(commitSha))
      invalid.commitSha = issueEvidenceFieldRules.commitSha.message;

    setErrors(invalid);

    if (Object.keys(invalid).length > 0) return null;

    const capacityProblem = screenshotCapacityProblem(
      files.accepted.length,
      spaces,
    );

    setProblem(capacityProblem);

    return capacityProblem === null
      ? { title, note, pullRequestUrl, commitSha }
      : null;
  }

  async function submit() {
    if (blocked || save.isPending) return;

    const scope = sessionResets.scope();

    setProblem(null);

    const body = recovery?.attempt ?? validatedFields();

    if (body === null) return;

    const version = conflict.latest?.version ?? base?.version;
    let attempt: AddAttempt | undefined;

    try {
      let saved = current;

      if (current === undefined || recovery !== null) {
        attempt =
          recovery?.status === "uncertain"
            ? recovery.attempt
            : { ...body, idempotencyKey: crypto.randomUUID() };

        saved = await save.mutateAsync({ fields: attempt });
      } else if (Object.keys(draft).length > 0) {
        const edits: EditIssueEvidence = {
          version: version ?? current.version,
        };

        for (const field of issueEvidenceFieldNames)
          if (draft[field] !== undefined) edits[field] = body[field];

        saved = await save.mutateAsync({
          evidenceId: current.id,
          fields: edits,
        });
      }

      if (!scope.current || saved === undefined) return;

      const available = spacesAfterSave(saved);

      if (available === null) {
        if (attempt !== undefined) setRecovery({ attempt, status: "removed" });
        else if (entry === undefined) setCreatedThenRemoved(true);

        return;
      }

      setRecovery(null);

      const lateProblem = screenshotCapacityProblem(
        files.accepted.length,
        available,
      );

      if (lateProblem !== null) {
        setBase(saved);
        setDraft({});
        conflict.clear();
        setProblem(lateProblem);

        if (attempt !== undefined) {
          if (entry === undefined) setCreatedThenRemoved(false);
          // Only a late capacity problem keeps the draft open on the saved entry.
          onRecover?.(saved);
        }

        return;
      }

      uploads.send(
        {
          kind: "evidence",
          key: issue.id,
          evidenceId: saved.id,
          issueIdentifier: issue.identifier,
        },
        files.accepted,
      );
      onClose();
    } catch (error) {
      if (!scope.current) return;

      const failure = toApiError(error);

      if (attempt !== undefined && failure.kind === "evidenceRemoved") {
        setRecovery({ attempt, status: "removed" });
      } else if (attempt !== undefined && evidenceWriteUncertain(failure)) {
        setRecovery({ attempt, status: "uncertain" });
      } else if (failure.kind === "versionConflict" && current !== undefined) {
        await conflict.read(
          failure.currentVersion ?? (version ?? current.version) + 1,
        );
      } else {
        const { fields: invalidFields, others } = splitFieldErrors(
          failure,
          fieldMap,
        );

        setErrors(invalidFields);
        setProblem(
          others.join(" ") ||
            (Object.keys(invalidFields).length === 0
              ? writeProblem(failure, "evidence")
              : null),
        );
      }
    }
  }

  return {
    errors,
    valueOf,
    change,
    submit,
    pending: save.isPending,
    blocked,
    orphaned,
    fieldsLocked,
    uncertain: recovery?.status === "uncertain",
    files,
    problem: problem ?? (orphaned ? null : conflict.message),
    retryConflict: orphaned ? undefined : conflict.retry,
  };
}
