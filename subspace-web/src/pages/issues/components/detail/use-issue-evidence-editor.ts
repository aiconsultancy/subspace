import { useLayoutEffect, useRef, useState } from "react";

import { useServices } from "@/app/services-context.ts";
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

import type { IssueEvidenceField } from "@/integrations/issues/evidence-fields.ts";
import type {
  EditIssueEvidence,
  IssueEvidence,
} from "@/integrations/issues/types.ts";
import type { RefObject } from "react";

const fieldMap = Object.fromEntries(
  issueEvidenceFieldNames.map((field) => [field, field] as const),
);

type FieldMessages = Partial<Record<IssueEvidenceField, string | undefined>>;

export interface IssueEvidenceDraftProps {
  readonly issueKey: string;
  readonly entry?: IssueEvidence;
  readonly orphaned?: boolean;
  readonly onClose: () => void;
  readonly onRecover?: (entry: IssueEvidence) => void;
}

/** Holds an evidence draft and keeps it through a failed write. */
export function useIssueEvidenceEditor(
  {
    issueKey,
    entry,
    orphaned: missing = false,
    onClose,
    onRecover,
  }: IssueEvidenceDraftProps,
  form: RefObject<HTMLFormElement | null>,
) {
  const { sessionResets } = useServices();
  const [base, setBase] = useState(entry);
  const [removedAfterSave, setRemovedAfterSave] = useState(false);
  const orphaned = missing || removedAfterSave;
  const current = orphaned ? undefined : (entry ?? base);
  const latestOrphaned = useRef(orphaned);

  // A refresh can confirm removal while a save is in flight.
  useLayoutEffect(() => {
    latestOrphaned.current = orphaned;
  }, [orphaned]);

  const [draft, setDraft] = useState<
    Partial<Record<IssueEvidenceField, string>>
  >({});

  const [errors, setErrors] = useState<FieldMessages>({});
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveIssueEvidence(issueKey);
  const conflict = useIssueEvidenceConflict(issueKey, current);
  const blocked = !orphaned && conflict.blocked;

  const { files, uploads, spaces, hasScreenshot, spacesAfterSave } =
    useEvidenceScreenshots(issueKey, current, form, !save.isPending);

  function valueOf(field: IssueEvidenceField) {
    return draft[field] ?? (conflict.latest ?? base)?.[field] ?? "";
  }

  function change(field: IssueEvidenceField, value: string) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  async function submit() {
    if (blocked || save.isPending) return;

    const scope = sessionResets.scope();

    const title = valueOf("title").trim();
    const noteText = valueOf("note");
    const note = noteText.trim() ? noteText : null;
    const pullRequestUrl = valueOf("pullRequestUrl").trim() || null;
    const commitSha = valueOf("commitSha").trim() || null;
    const invalid: FieldMessages = {};

    if (!title) invalid.title = "Say what this evidence shows.";

    if (note === null && files.accepted.length === 0 && !hasScreenshot)
      invalid.note = "Add a note or at least one screenshot.";

    if (!issueEvidenceFieldRules.pullRequestUrl.accepts(pullRequestUrl))
      invalid.pullRequestUrl = issueEvidenceFieldRules.pullRequestUrl.message;

    if (!issueEvidenceFieldRules.commitSha.accepts(commitSha))
      invalid.commitSha = issueEvidenceFieldRules.commitSha.message;

    setErrors(invalid);
    setProblem(null);

    if (Object.keys(invalid).length > 0) return;

    const count = files.accepted.length;
    const capacityProblem = screenshotCapacityProblem(count, spaces);

    if (capacityProblem !== null) {
      setProblem(capacityProblem);

      return;
    }

    const body = { title, note, pullRequestUrl, commitSha };
    const version = conflict.latest?.version ?? base?.version;

    try {
      let saved = current;

      if (current === undefined) {
        saved = await save.mutateAsync({ fields: body });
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

      const available =
        current !== undefined && latestOrphaned.current
          ? null
          : spacesAfterSave(saved);

      if (available === null) {
        setRemovedAfterSave(true);

        return;
      }

      const lateProblem = screenshotCapacityProblem(count, available);

      if (lateProblem !== null) {
        setBase(saved);
        setDraft({});
        conflict.clear();
        setProblem(lateProblem);

        if (current === undefined) {
          setRemovedAfterSave(false);
          onRecover?.(saved);
        }

        return;
      }

      uploads.send(
        { kind: "evidence", key: issueKey, evidenceId: saved.id },
        files.accepted,
      );
      onClose();
    } catch (error) {
      if (!scope.current) return;

      const failure = toApiError(error);

      if (failure.kind === "versionConflict" && current !== undefined) {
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
    files,
    problem: problem ?? (orphaned ? null : conflict.message),
    retryConflict: orphaned ? undefined : conflict.retry,
  };
}
