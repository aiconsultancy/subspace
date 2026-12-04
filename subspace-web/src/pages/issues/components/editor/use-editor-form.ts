import { useForm, useSelector } from "@tanstack/react-form";
import { useState } from "react";

import { isChanged } from "./editor-model.ts";
import { initialValues } from "./editor-mode.ts";

import type { EditorValues } from "./editor-model.ts";
import type { EditorMode } from "./editor-mode.ts";
import type { Setter } from "./editor-types.ts";

/** The drawer's values in a TanStack form, and where they started. */
export function useEditorForm(mode: EditorMode) {
  const [initial, setInitial] = useState(() => initialValues(mode));
  const form = useForm({ defaultValues: initial });
  const values: EditorValues = useSelector(form.store, (state) => state.values);

  const set: Setter = (...[field, value]) => {
    if (field === "labelIds") form.setFieldValue(field, value);
    else if (field === "type") form.setFieldValue(field, value);
    else form.setFieldValue(field, value);
  };

  return {
    values,
    initial,
    set,
    /** True when editing and a value differs from the issue. */
    changed: mode.kind === "edit" && isChanged(values, initial),
    /** Starts again from the issue as it is now (after a conflict). */
    restart: (fresh: EditorValues) => {
      setInitial(fresh);
      form.reset(fresh);
    },
  };
}
