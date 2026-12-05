import { useState } from "react";

import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import { apiFields, firstError, validate } from "./editor-model.ts";
import { problemFor, rebasedNote } from "./editor-mode.ts";

import type {
  EditorErrors,
  EditorField,
  EditorValues,
} from "./editor-model.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";
import type {
  EditorProblem,
  EditorStart,
  Effective,
  IssueEditorDrawerProps,
} from "./editor-mode.ts";

export interface EditorSaveOptions {
  readonly edit: boolean;
  readonly values: EditorValues;
  readonly start: EditorStart;
  readonly effective: Effective;
  readonly onSubmit: IssueEditorDrawerProps["onSubmit"];
  readonly onReload: IssueEditorDrawerProps["onReload"];
  readonly focusField: (field: EditorField | null) => void;
  /** Moves the edit onto the issue as it is now; the fields both people changed. */
  readonly rebase: (issue: IssueDetail) => readonly EditorField[];
}

/**
 * Saving the drawer: client checks first, then the API. A 422 puts messages
 * under the fields; a conflict on edit loads the other person's changes
 * under the person's own; nothing is ever sent again without the person.
 */
export function useEditorSave({
  edit,
  values,
  start,
  effective,
  onSubmit,
  onReload,
  focusField,
  rebase,
}: EditorSaveOptions) {
  const [errors, setErrors] = useState<EditorErrors>({});
  const [problem, setProblem] = useState<EditorProblem | null>(null);
  const [reloading, setReloading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    const found = validate(values, edit ? start.values : null);

    setErrors(found);

    if (Object.keys(found).length > 0) {
      setProblem(null);
      focusField(firstError(found));

      return;
    }

    setSubmitting(true);

    try {
      await onSubmit(values, effective, start);
      setSubmitting(false);
    } catch (error) {
      const failure = toApiError(error);

      const server =
        failure.kind === "invalid"
          ? splitFieldErrors(failure, apiFields).fields
          : {};

      setErrors(server);
      setProblem(problemFor(failure, edit));
      setSubmitting(false);
      focusField(firstError(server));
    }
  };

  const loadTheirs = async () => {
    if (!onReload) return;

    setReloading(true);

    try {
      const both = rebase(await onReload());

      setErrors({});
      setProblem(rebasedNote(both));
      setReloading(false);
    } catch (error) {
      setProblem({ message: writeProblem(toApiError(error), "issue") });
      setReloading(false);
    }
  };

  return { errors, problem, reloading, submitting, submit, loadTheirs };
}
