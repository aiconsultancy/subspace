import { cn } from "cn";

import { Label } from "@/components/ui/label.tsx";

import { FieldError } from "./FieldError.tsx";

import type { ReactNode } from "react";

export interface FormFieldProps {
  /** The control's ID; its help is `<id>-help` and its error `<id>-error`. */
  readonly id: string;
  readonly label: string;
  /** A hint under the control. */
  readonly help?: ReactNode;
  readonly error?: string | null | undefined;
  readonly className?: string;
  /** The control, given `id` and `fieldDescription(id, …)`. */
  readonly children: ReactNode;
}

/**
 * A form field: its label, the control, then its help and its error. The
 * control takes `aria-describedby` and `aria-invalid` from `field-aria.ts`.
 *
 * ```tsx
 * <FormField id="title" label="Title" error={error}>
 *   <Input id="title" aria-invalid={invalidWith(error)}
 *     aria-describedby={describedBy(error && "title-error")} … />
 * </FormField>
 * ```
 */
export function FormField({
  id,
  label,
  help,
  error,
  className,
  children,
}: FormFieldProps) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {help === undefined || help === null ? null : (
        <div id={`${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </div>
      )}
      <FieldError id={`${id}-error`}>{error}</FieldError>
    </div>
  );
}
