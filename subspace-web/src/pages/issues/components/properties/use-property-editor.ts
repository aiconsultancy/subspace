import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useEditIssue } from "@/integrations/issues/mutations.ts";
import {
  draftOf,
  properties,
  sameDraft,
} from "@/integrations/issues/properties.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Draft, PropertyField } from "@/integrations/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

interface Editing {
  readonly field: PropertyField;
  readonly draft: Draft;
  /** The value and version the edit started from. */
  readonly start: Draft;
  readonly version: number;
  readonly saving: boolean;
  readonly error: string | null;
  /** A conflict: move onto the issue once a newer version arrives. */
  readonly reloading: boolean;
  /** Counts failed saves, so the control takes focus again after each. */
  readonly attempt: number;
}

/**
 * One property edited at a time, in place. The draft and its starting
 * version survive refreshes; a conflict keeps the draft and moves its start
 * and version onto the newer issue; a refresh that makes the property read
 * only ends the edit with a note.
 */
const conflictText =
  "Someone else changed this issue. Your change is kept on their version; save it again.";

export function usePropertyEditor(
  issue: IssueDetail,
  editable: ReadonlySet<PropertyField>,
) {
  const { queryClient } = useServices();
  const save = useEditIssue(issue.identifier);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [lost, setLost] = useState<PropertyField | null>(null);
  const [returnTo, setReturnTo] = useState<PropertyField | null>(null);

  if (editing && !editable.has(editing.field)) {
    setEditing(null);
    setLost(editing.field);
  }

  if (editing?.reloading === true && issue.version !== editing.version)
    setEditing({
      ...editing,
      start: draftOf(editing.field, issue),
      version: issue.version,
      reloading: false,
    });

  if (lost !== null && editable.has(lost)) setLost(null);

  const close = (field: PropertyField) => {
    setEditing(null);
    setReturnTo(field);
  };

  const submit = async (current: Editing) => {
    if (sameDraft(current.draft, current.start)) {
      close(current.field);

      return;
    }

    setEditing({ ...current, saving: true, error: null });

    try {
      await save.mutateAsync({
        ...properties[current.field].write(current.draft, issue),
        version: current.version,
      });
      close(current.field);
    } catch (error) {
      const problem = toApiError(error);
      const reload = ["versionConflict", "forbidden", "notFound"];

      setEditing({
        ...current,
        saving: false,
        error:
          problem.kind === "versionConflict"
            ? conflictText
            : writeProblem(problem, "issue"),
        reloading: problem.kind === "versionConflict",
        attempt: current.attempt + 1,
      });

      if (reload.includes(problem.kind))
        void queryClient.invalidateQueries({
          queryKey: issueKeys.detail(issue.identifier),
        });
    }
  };

  return {
    editing,
    /** The property whose edit a refresh ended. */
    lost,
    /** The row whose pencil takes focus after an edit ends. */
    returnTo,
    handleReturned: () => {
      setReturnTo(null);
    },
    dirty: editing !== null && !sameDraft(editing.draft, editing.start),
    start: (field: PropertyField) => {
      if (editing !== null || !editable.has(field)) return;

      const draft = draftOf(field, issue);

      setLost(null);
      setEditing({
        field,
        draft,
        start: draft,
        version: issue.version,
        saving: false,
        error: null,
        reloading: false,
        attempt: 0,
      });
    },
    handleDraftChange: (draft: Draft) => {
      if (editing && !editing.saving) setEditing({ ...editing, draft });
    },
    handleDiscard: () => {
      if (editing && !editing.saving) close(editing.field);
    },
    handleSave: () => {
      if (editing && !editing.saving) void submit(editing);
    },
  };
}

export type PropertyEditorState = ReturnType<typeof usePropertyEditor>;
