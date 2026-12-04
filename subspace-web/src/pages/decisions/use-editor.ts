import { useEffect, useState } from "react";

import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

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
  /** The decision changed (409): read it again; the editor takes its version. */
  readonly onChanged: () => void;
  /** The change was refused (403): close and say why. */
  readonly onStale: (message: string) => void;
  /** The decision is gone, or access to it. */
  readonly onGone: () => void;
  readonly onCancel: () => void;
}

/**
 * An editor's failures and focus: a field message focuses the field; a
 * stale version keeps the editor and its input open on the newer decision;
 * a refusal closes the editor through `onStale`.
 */
export function useEditor(
  field: RefObject<HTMLElement | null>,
  props: Pick<
    EditorProps,
    "decision" | "version" | "onChanged" | "onStale" | "onGone"
  >,
  /** What it says when the decision moved on under the editor. */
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
    /** True (and says so) when the decision moved on since the editor's version. */
    stale: () => {
      if (props.decision.version === props.version) return false;

      setFieldError(null);
      setFormError(changed);
      props.onChanged();

      return true;
    },
    /**
     * A failed save: a 400 or 422 beside the field; a 409 keeps the editor
     * and its input and re-reads; a 403 closes and re-reads; a 404 means
     * the decision has gone; anything else shows in the editor.
     */
    fail: (error: unknown) => {
      const apiError = toApiError(error);
      const message = writeProblem(apiError, "decision");

      setFieldError(null);
      setFormError(null);

      switch (apiError.kind) {
        case "invalid": {
          setFieldError(message);
          field.current?.focus();
          break;
        }

        case "versionConflict": {
          setFormError(changed);
          props.onChanged();
          break;
        }

        case "forbidden": {
          props.onStale(message);
          break;
        }

        case "notFound": {
          props.onGone();
          break;
        }

        default: {
          setFormError(message);
        }
      }
    },
  };
}
