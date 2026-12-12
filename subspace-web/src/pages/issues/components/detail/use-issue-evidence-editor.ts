import { useRef, useState } from "react";

import {
  issueEvidenceFieldNames,
  issueEvidenceFieldRules,
} from "@/integrations/issues/evidence-fields.ts";
import { useSaveIssueEvidence } from "@/integrations/issues/mutations.ts";
import { useIssueUploadList } from "@/integrations/issues/uploads.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import {
  evidenceScreenshotPolicy,
  maxIssueEvidenceImages,
} from "@/lib/files/attachment-rules.ts";
import { formatFileSize } from "@/lib/files/file-kind.ts";
import { usePendingIssueFiles } from "@/pages/issues/components/files/use-pending-issue-files.ts";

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

const screenshotSize = formatFileSize(
  evidenceScreenshotPolicy.maxBytes,
).replace(".0 MB", " MB");

export const screenshotHint = `Or drop images here, or paste a screenshot. ${evidenceScreenshotPolicy.kindsLabel}, up to ${screenshotSize} each.`;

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

  const [conflictVersion, setConflictVersion] = useState<number | null>(null);
  const [errors, setErrors] = useState<FieldMessages>({});
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveIssueEvidence(issueKey);

  const { uploads, entries: queued } = useIssueUploadList(
    entry === undefined
      ? null
      : { kind: "evidence", key: issueKey, evidenceId: entry.id },
  );

  const files = usePendingIssueFiles(!save.isPending, {
    scope: "page",
    policy: evidenceScreenshotPolicy,
    filesInFields: form,
    limit: {
      spaces:
        maxIssueEvidenceImages - (entry?.media.length ?? 0) - queued.length,
      message: `An evidence entry can have at most ${maxIssueEvidenceImages} screenshots.`,
    },
  });

  function valueOf(field: IssueEvidenceField) {
    return (
      draft[field] ??
      (conflictVersion === null ? base.current : entry)?.[field] ??
      ""
    );
  }

  function change(field: IssueEvidenceField, value: string) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  async function submit() {
    const title = valueOf("title").trim();
    const noteText = valueOf("note");
    const note = noteText.trim() ? noteText : null;
    const pullRequestUrl = valueOf("pullRequestUrl").trim() || null;
    const commitSha = valueOf("commitSha").trim() || null;
    const invalid: FieldMessages = {};

    if (!title) invalid.title = "Say what this evidence shows.";

    if (note === null && files.accepted.length === 0 && !entry?.media.length)
      invalid.note = "Add a note or at least one screenshot.";

    if (!issueEvidenceFieldRules.pullRequestUrl.accepts(pullRequestUrl))
      invalid.pullRequestUrl = issueEvidenceFieldRules.pullRequestUrl.message;

    if (!issueEvidenceFieldRules.commitSha.accepts(commitSha))
      invalid.commitSha = issueEvidenceFieldRules.commitSha.message;

    setErrors(invalid);
    setProblem(null);

    if (Object.keys(invalid).length > 0) return;

    const body = { title, note, pullRequestUrl, commitSha };

    try {
      let saved = entry;

      if (entry === undefined) {
        saved = await save.mutateAsync({ fields: body });
      } else if (Object.keys(draft).length > 0) {
        const edits: EditIssueEvidence = {
          version: conflictVersion ?? base.current?.version ?? entry.version,
        };

        for (const field of issueEvidenceFieldNames)
          if (draft[field] !== undefined) edits[field] = body[field];

        saved = await save.mutateAsync({
          evidenceId: entry.id,
          fields: edits,
        });
      }

      if (saved === undefined) return;

      uploads.send(
        { kind: "evidence", key: issueKey, evidenceId: saved.id },
        files.accepted,
      );
      onClose();
    } catch (error) {
      const failure = toApiError(error);

      if (failure.kind === "versionConflict") {
        setConflictVersion(failure.currentVersion);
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

  const lastEditor =
    entry?.version === conflictVersion
      ? entry.updatedBy?.displayName
      : undefined;

  const conflict =
    conflictVersion === null
      ? null
      : `${lastEditor ?? "Someone else"} changed this evidence while you were editing. Your changes are kept. Save again to apply them.`;

  return {
    errors,
    valueOf,
    change,
    submit,
    pending: save.isPending,
    files,
    problem: problem ?? conflict,
  };
}
