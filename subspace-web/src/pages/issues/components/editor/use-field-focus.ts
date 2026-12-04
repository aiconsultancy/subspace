import { useRef } from "react";

import type { EditorField } from "./editor-model.ts";
import type { Register } from "./editor-types.ts";

function focusElement(element: HTMLElement | undefined) {
  element?.focus();

  if (element instanceof HTMLInputElement && element.type === "text")
    element.setSelectionRange(element.value.length, element.value.length);
}

/**
 * Keeps each field's control so the drawer can focus the first error, and
 * focuses `first` as soon as it is on the page. The drawer's content mounts
 * a moment after the drawer, so an effect would find nothing to focus.
 */
export function useFieldFocus(first: EditorField) {
  const fields = useRef(new Map<EditorField, HTMLElement>());
  const pending = useRef<EditorField | null>(first);

  const register: Register = (field) => (element) => {
    if (!element) {
      fields.current.delete(field);

      return;
    }

    fields.current.set(field, element);

    if (pending.current !== field) return;

    pending.current = null;
    focusElement(element);
  };

  const focusField = (field: EditorField | null) => {
    focusElement(field === null ? undefined : fields.current.get(field));
  };

  return { register, focusField };
}
