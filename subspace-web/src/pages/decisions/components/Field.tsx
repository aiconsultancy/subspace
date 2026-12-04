import { labelClass } from "@/pages/decisions/field-styles.ts";

import { FieldError } from "./FieldError.tsx";
import { FieldHelp } from "./FieldHelp.tsx";

import type { ReactNode } from "react";

export interface FieldProps {
  /** The control's ID; its help is `<id>-help` and its error `<id>-error`. */
  readonly id: string;
  readonly label: string;
  readonly error?: string | undefined;
  readonly help?: string;
  readonly children: ReactNode;
}

/** A label, the control, then its help and its error. */
export function Field({ id, label, error, help, children }: FieldProps) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      {children}
      {help === undefined ? null : (
        <FieldHelp id={`${id}-help`}>{help}</FieldHelp>
      )}
      {error === undefined ? null : (
        <FieldError id={`${id}-error`}>{error}</FieldError>
      )}
    </div>
  );
}
