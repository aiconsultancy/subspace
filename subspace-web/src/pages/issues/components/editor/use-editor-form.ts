import { useForm, useSelector } from "@tanstack/react-form";
import { useState } from "react";

import { isChanged, valuesOf } from "./editor-model.ts";
import { initialStart } from "./editor-mode.ts";

import type { EditorValues } from "./editor-model.ts";
import type { EditorMode, EditorStart } from "./editor-mode.ts";
import type { Setter } from "./editor-types.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

/** The drawer's values in a TanStack form, and where they started. */
export function useEditorForm(mode: EditorMode) {
  const [start, setStart] = useState<EditorStart>(() => initialStart(mode));
  const initial = start.values;
  const form = useForm({ defaultValues: initial });
  const values: EditorValues = useSelector(form.store, (state) => state.values);

  const set: Setter = (...[field, value]) => {
    if (field === "labelIds") form.setFieldValue(field, value);
    else if (field === "type") form.setFieldValue(field, value);
    else form.setFieldValue(field, value);
  };

  return {
    values,
    start,
    set,
    /** True when editing and a value differs from the issue. */
    changed: mode.kind === "edit" && isChanged(values, initial),
    /** Starts again from the issue as it is now (after a conflict). */
    restart: (issue: IssueDetail) => {
      const fresh = valuesOf(issue);

      setStart({ values: fresh, version: issue.version });
      form.reset(fresh);
    },
  };
}
