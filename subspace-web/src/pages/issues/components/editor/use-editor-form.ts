import { useForm, useSelector } from "@tanstack/react-form";
import { useState } from "react";

import { isChanged, rebase, valuesOf } from "./editor-model.ts";
import { initialStart } from "./editor-mode.ts";

import type { EditorValues } from "./editor-model.ts";
import type { EditorMode, EditorStart } from "./editor-mode.ts";
import type { Setter } from "./editor-types.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The drawer's values in a TanStack form, and where they started. */
export function useEditorForm(mode: EditorMode) {
  const [start, setStart] = useState<EditorStart>(() => initialStart(mode));
  // What the form was last filled with; `start` is what changes compare to.
  const [filled, setFilled] = useState(start.values);
  const form = useForm({ defaultValues: filled });
  const values: EditorValues = useSelector(form.store, (state) => state.values);

  const set: Setter = (...[field, value]) => {
    form.setFieldValue(field, value);
  };

  return {
    values,
    start,
    set,
    /** True when a value differs from where the drawer started. */
    filledIn: isChanged(values, start.values),
    /**
     * Moves the edit onto the issue as it is now (after a conflict): the
     * person's changes stay on top of the newer values. Returns the fields
     * both people changed.
     */
    rebase: (issue: IssueDetail) => {
      const theirs = valuesOf(issue);
      // The form's values now, not when the reload began: the person may
      // have typed while the issue was read.
      const moved = rebase(form.state.values, start.values, theirs);

      setStart({ values: theirs, version: issue.version });
      setFilled(moved.values);
      form.reset(moved.values);

      return moved.both;
    },
  };
}
