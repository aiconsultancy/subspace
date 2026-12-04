import { useEffect, useState } from "react";

import { editorFailure } from "./lifecycle.ts";

import type { RefObject } from "react";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/** What every lifecycle editor gets from the aside. */
export interface EditorProps {
  readonly decision: DecisionDetail;
  readonly reference: string;
  /** The decision's version when the editor opened. */
  readonly version: number;
  /** Saved: close, announce `message` and return focus to the opener. */
  readonly onSaved: (message: string) => void;
  /** The decision changed (409) or the change was refused (403). */
  readonly onStale: (message: string) => void;
  /** The decision is gone, or access to it. */
  readonly onGone: () => void;
  readonly onCancel: () => void;
}

/**
 * An editor's failures and focus: a field message focuses the field; a
 * stale version or a refusal closes the editor through `onStale`.
 */
export function useEditor(
  field: RefObject<HTMLElement | null>,
  props: Pick<EditorProps, "decision" | "version" | "onStale" | "onGone">,
  fields: readonly string[],
  changed: string,
) {
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // The editor's field takes focus when it opens.
  useEffect(() => {
    field.current?.focus();
  }, [field]);

  return {
    fieldError,
    formError,
    /** Puts a client-side message on the field. */
    invalid: (message: string) => {
      setFieldError(message);
      setFormError(null);
      field.current?.focus();
    },
    clear: () => {
      setFieldError(null);
      setFormError(null);
    },
    /** True (and closes the editor) when the decision moved on since it opened. */
    stale: () => {
      if (props.decision.version === props.version) return false;

      props.onStale(changed);

      return true;
    },
    fail: (error: unknown) => {
      const failure = editorFailure(error, fields, changed);

      switch (failure.kind) {
        case "field": {
          setFieldError(failure.message);
          setFormError(null);
          field.current?.focus();
          break;
        }

        case "stale": {
          props.onStale(failure.message);
          break;
        }

        case "gone": {
          props.onGone();
          break;
        }

        case "form": {
          setFieldError(null);
          setFormError(failure.message);
          break;
        }
      }
    },
  };
}
