import { useRef, useState } from "react";

import {
  issueEvidenceFieldNames,
  issueEvidenceFieldRules,
} from "@/integrations/issues/evidence-fields.ts";
import { useSaveIssueEvidence } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import { useEvidenceScreenshots } from "./use-evidence-screenshots.ts";
import { useIssueEvidenceConflict } from "./use-issue-evidence-conflict.ts";

import type { IssueEvidenceField } from "@/integrations/issues/evidence-fields.ts";
import type {
  EditIssueEvidence,
  IssueEvidence,
} from "@/integrations/issues/types.ts";
import type { RefObject } from "react";

export { screenshotHint } from "./use-evidence-screenshots.ts";

const fieldMap = Object.fromEntries(
  issueEvidenceFieldNames.map((field) => [field, field] as const),
);

type FieldMessages = Partial<Record<IssueEvidenceField, string | undefined>>;

export interface IssueEvidenceDraftProps {
  readonly issueKey: string;
  readonly entry?: IssueEvidence;
  readonly onClose: () => void;
}

/** Holds an evidence draft and keeps it through a failed write. */
export function useIssueEvidenceEditor(
  { issueKey, entry, onClose }: IssueEvidenceDraftProps,
  form: RefObject<HTMLFormElement | null>,
) {
  const base = useRef(entry);

  const [draft, setDraft] = useState<
    Partial<Record<IssueEvidenceField, string>>
  >({});

  const [errors, setErrors] = useState<FieldMessages>({});
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveIssueEvidence(issueKey);
  const conflict = useIssueEvidenceConflict(issueKey, entry);

  const { files, uploads, checkAtSave } = useEvidenceScreenshots(
    issueKey,
    entry,
    form,
    !save.isPending,
  );

  function valueOf(field: IssueEvidenceField) {
    return draft[field] ?? (conflict.latest ?? base.current)?.[field] ?? "";
  }

  function change(field: IssueEvidenceField, value: string) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  async function submit() {
    if (conflict.blocked || save.isPending) return;

    const generation = uploads.generation;

    const { entryGone, hasScreenshot, spaces } = checkAtSave();

    if (entryGone) return;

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

    if (files.accepted.length > spaces) {
      setProblem(
        spaces === 1
          ? "Only 1 screenshot place is left. Remove staged screenshots to continue."
          : `Only ${spaces} screenshot places are left. Remove staged screenshots to continue.`,
      );

      return;
    }

    const body = { title, note, pullRequestUrl, commitSha };
    const version = conflict.latest?.version ?? base.current?.version;

    try {
      let saved = entry;

      if (entry === undefined) {
        saved = await save.mutateAsync({ fields: body, generation });
      } else if (Object.keys(draft).length > 0) {
        const edits: EditIssueEvidence = {
          version: version ?? entry.version,
        };

        for (const field of issueEvidenceFieldNames)
          if (draft[field] !== undefined) edits[field] = body[field];

        saved = await save.mutateAsync({
          evidenceId: entry.id,
          fields: edits,
          generation,
        });
      }

      if (generation !== uploads.generation || saved === undefined) return;

      uploads.send(
        { kind: "evidence", key: issueKey, evidenceId: saved.id },
        files.accepted,
        generation,
      );
      onClose();
    } catch (error) {
      if (generation !== uploads.generation) return;

      const failure = toApiError(error);

      if (failure.kind === "versionConflict" && entry !== undefined) {
        await conflict.read(failure.currentVersion ?? entry.version + 1);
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
    blocked: conflict.blocked,
    files,
    problem: problem ?? conflict.message,
    retryConflict: conflict.retry,
  };
}
