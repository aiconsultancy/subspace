import type { EditorField, EditorValues } from "./editor-model.ts";

/** A field and a value of its type. */
export type FieldValue = {
  readonly [Field in EditorField]: readonly [Field, EditorValues[Field]];
}[EditorField];

/** Sets one field of the drawer's values. */
export type Setter = (...change: FieldValue) => void;

/** Registers a field's focusable control, to focus the first error. */
export type Register = (
  field: EditorField,
) => (element: HTMLElement | null) => void;
