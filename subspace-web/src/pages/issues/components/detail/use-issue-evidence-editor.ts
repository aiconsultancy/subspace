import { useState } from "react";

import { useSaveIssueEvidence } from "@/integrations/issues/mutations.ts";
import { useIssueUploadList } from "@/integrations/issues/uploads.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import {
  issueEvidenceImageKinds,
  maxIssueEvidenceImageBytes,
  maxIssueEvidenceImages,
} from "@/lib/files/attachment-rules.ts";
import {
  issueEvidenceCommitPattern,
  issueEvidencePullRequestUrl,
} from "@/lib/issue-evidence-fields.ts";
import { usePendingIssueFiles } from "@/pages/issues/components/files/use-pending-issue-files.ts";

import type {
  EditIssueEvidence,
  IssueEvidence,
} from "@/integrations/issues/types.ts";
import type { RefObject } from "react";

const issueEvidenceFields = [
  "title",
  "note",
  "pullRequestUrl",
  "commitSha",
] as const;

export type IssueEvidenceField = (typeof issueEvidenceFields)[number];

const fieldMap = Object.fromEntries(
  issueEvidenceFields.map((field) => [field, field] as const),
);

type FieldMessages = Partial<Record<IssueEvidenceField, string | undefined>>;

export const screenshotHint = `Or drop images here, or paste a screenshot. ${issueEvidenceImageKinds}, up to ${maxIssueEvidenceImageBytes / (1024 * 1024)} MB each.`;

/** Holds an evidence draft and keeps it through a failed write. */
export function useIssueEvidenceEditor(
  issueKey: string,
  entry: IssueEvidence | undefined,
  form: RefObject<HTMLFormElement | null>,
  onClose: () => void,
) {
  const [editor, setEditor] = useState<{
    readonly base: IssueEvidence | undefined;
    readonly draft: Partial<Record<IssueEvidenceField, string>>;
  }>({ base: entry, draft: {} });

  const { base, draft } = editor;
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
    imagesOnly: true,
    filesInFields: form,
    limit: {
      spaces:
        maxIssueEvidenceImages - (entry?.media.length ?? 0) - queued.length,
      message: `An evidence entry can have at most ${maxIssueEvidenceImages} screenshots.`,
    },
  });

  function valueOf(field: IssueEvidenceField) {
    return (
      draft[field] ?? (conflictVersion === null ? base : entry)?.[field] ?? ""
    );
  }

  function change(field: IssueEvidenceField, value: string) {
    setEditor((previous) => ({
      ...previous,
      draft: { ...previous.draft, [field]: value },
    }));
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

    if (
      pullRequestUrl !== null &&
      issueEvidencePullRequestUrl(pullRequestUrl) === null
    )
      invalid.pullRequestUrl = "Enter an HTTPS pull request URL.";

    if (commitSha !== null && !issueEvidenceCommitPattern.test(commitSha))
      invalid.commitSha = "Enter 7 to 64 hexadecimal characters.";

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
          version: conflictVersion ?? base?.version ?? entry.version,
        };

        for (const field of issueEvidenceFields)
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
