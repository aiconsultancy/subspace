import { useRef, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  issueEvidenceFieldNames,
  issueEvidenceFieldRules,
} from "@/integrations/issues/evidence-fields.ts";
import { useSaveIssueEvidence } from "@/integrations/issues/mutations.ts";

import { heldDraft, useRememberDraft } from "./evidence-drafts.ts";
import {
  afterFailedWrite,
  busyProblem,
  claimAdd,
  draftOf,
  evidenceWriteProblem,
  heldScreenshots,
  initialWrite,
  settleSavedAdd,
  shownAttempt,
} from "./evidence-editor-write.ts";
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
import type { EditorWrite, EvidenceDraft } from "./evidence-editor-write.ts";

type FieldMessages = Partial<Record<IssueEvidenceField, string | undefined>>;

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
  const held = heldDraft(services, issue, entry);
  const { sessionResets } = services;

  const [write, setWrite] = useState<EditorWrite>(() =>
    initialWrite(services, issue.id, entry),
  );

  // Two submit events can arrive before the next render.
  const inFlight = useRef(false);
  const fieldsLocked = write.kind === "submit" || write.kind === "retry";

  const [base, setBase] = useState(held?.entry ?? entry);
  const [createdThenRemoved, setCreatedThenRemoved] = useState(false);

  const removed =
    write.kind === "recover" ||
    (write.kind === "submit" && write.from === "recover") ||
    (entry === undefined ? createdThenRemoved : missing);

  const current =
    removed || write.kind === "retry" ? undefined : (entry ?? base);

  const [draft, setDraft] = useState<EvidenceDraft>(held?.fields ?? {});
  const [errors, setErrors] = useState<FieldMessages>({});
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveIssueEvidence(issue);
  const conflict = useIssueEvidenceConflict(issue.id, current);
  const blocked = !removed && conflict.blocked;

  const { files, uploads, spaces, hasScreenshot, spacesAfterSave } =
    useEvidenceScreenshots(
      issue,
      current,
      form,
      !fieldsLocked,
      held?.staged ?? heldScreenshots(services, issue.id, entry),
    );

  const { showDraft, forgetSaved } = useRememberDraft({
    issue,
    entry: base,
    fields: draft,
    staged: files.staged,
    writing: write.kind,
  });

  function valueOf(field: IssueEvidenceField) {
    const attempt = shownAttempt(write);

    if (attempt !== null) return attempt[field] ?? "";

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

  /**
   * Sends the Add or the edit; resolves to the saved entry, undefined with nothing to save,
   * or why an Add was not sent.
   */
  async function send(
    body: EvidenceFields,
    attempt: AddAttempt | null,
    from: "edit" | "recover" | "retry",
  ) {
    if (attempt !== null) {
      if (!claimAdd(services, issue.id, attempt, files.staged)) return "busy";

      setWrite({ kind: "submit", attempt, from });

      return save.mutateAsync({ fields: attempt });
    }

    if (current === undefined || Object.keys(draft).length === 0)
      return current;

    const edits: EditIssueEvidence = {
      version: conflict.latest?.version ?? base?.version ?? current.version,
    };

    for (const field of issueEvidenceFieldNames)
      if (draft[field] !== undefined) edits[field] = body[field];

    setWrite({ kind: "submit", attempt: null, from });

    return save.mutateAsync({ evidenceId: current.id, fields: edits });
  }

  function saved(entrySaved: IssueEvidence, attempt: AddAttempt | null) {
    // Another form for this issue already settled the same attempt and sent its screenshots.
    if (!settleSavedAdd(services, issue.id, attempt)) {
      onClose();

      return;
    }

    const available = spacesAfterSave(entrySaved);

    if (available === null) {
      if (attempt === null) {
        if (entry === undefined) setCreatedThenRemoved(true);

        setWrite({ kind: "edit" });
      } else {
        setDraft(draftOf(attempt));
        setWrite({ kind: "recover" });
      }

      return;
    }

    setWrite({ kind: "edit" });

    const lateProblem = screenshotCapacityProblem(
      files.accepted.length,
      available,
    );

    if (lateProblem !== null) {
      setBase(entrySaved);
      setDraft({});
      conflict.clear();
      setProblem(lateProblem);

      if (attempt !== null) {
        if (entry === undefined) setCreatedThenRemoved(false);
        // Only a late capacity problem keeps the draft open on the saved entry.
        onRecover?.(entrySaved);
      }

      return;
    }

    forgetSaved();
    uploads.send(
      { kind: "evidence", key: issue.id, evidenceId: entrySaved.id },
      files.accepted,
    );
    onClose();
  }

  async function failed(
    error: unknown,
    attempt: AddAttempt | null,
    from: "edit" | "recover" | "retry",
  ) {
    const outcome = afterFailedWrite(
      services,
      issue.id,
      { attempt, current, from },
      error,
    );

    if (outcome.draft !== null) setDraft(outcome.draft);

    setWrite(outcome.write);

    const { failure } = outcome;

    if (failure === null) return;

    if (failure.kind === "versionConflict" && current !== undefined) {
      const version = conflict.latest?.version ?? base?.version;

      await conflict.read(
        failure.currentVersion ?? (version ?? current.version) + 1,
      );

      return;
    }

    const details = evidenceWriteProblem(failure);
    setErrors(details.fields);
    setProblem(details.message);
  }

  async function submit() {
    if (blocked || inFlight.current) return;

    const scope = sessionResets.scope();

    setProblem(null);

    const retrying = write.kind === "retry" ? write.attempt : null;
    const body = retrying ?? validatedFields();

    if (body === null) return;

    let from: "edit" | "recover" | "retry" = removed ? "recover" : "edit";

    if (retrying !== null) from = "retry";

    let attempt = retrying;

    if (attempt === null && current === undefined)
      attempt = { ...body, idempotencyKey: crypto.randomUUID() };

    inFlight.current = true;

    try {
      const result = await send(body, attempt, from);

      // The issue's other unresolved Add keeps its place; this draft stays editable.
      if (result === "busy") setProblem(busyProblem);
      else if (scope.current && result !== undefined) saved(result, attempt);
    } catch (error) {
      if (scope.current) await failed(error, attempt, from);
    }

    inFlight.current = false;
  }

  return {
    dirty: showDraft,
    errors,
    valueOf,
    change,
    submit,
    pending: write.kind === "submit",
    blocked,
    orphaned: removed && write.kind !== "retry",
    fieldsLocked,
    uncertain: write.kind === "retry",
    files,
    problem: problem ?? (removed ? null : conflict.message),
    retryConflict: removed ? undefined : conflict.retry,
  };
}
