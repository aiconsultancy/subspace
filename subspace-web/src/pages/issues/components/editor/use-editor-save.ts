import { useState } from "react";

import { toApiError } from "@/lib/api/errors.ts";
import { writeErrorSentence } from "@/pages/issues/messages.ts";

import { firstError, serverErrors, validate } from "./editor-model.ts";
import { problemFor } from "./editor-mode.ts";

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
  /** Starts again from the issue as it is now (after a conflict). */
  readonly restart: (issue: IssueDetail) => void;
}

/**
 * Saving the drawer: client checks first, then the API. A 422 puts messages
 * under the fields; a conflict on edit offers the other person's changes;
 * nothing is ever sent again without the person.
 */
export function useEditorSave({
  edit,
  values,
  start,
  effective,
  onSubmit,
  onReload,
  focusField,
  restart,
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
        failure.kind === "invalid" ? serverErrors(failure).fields : {};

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
      restart(await onReload());
      setErrors({});
      setProblem(null);
      setReloading(false);
    } catch (error) {
      setProblem({ message: writeErrorSentence(toApiError(error)) });
      setReloading(false);
    }
  };

  return { errors, problem, reloading, submitting, submit, loadTheirs };
}
