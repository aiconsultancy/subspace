import { cn } from "cn";

import type { ReactNode } from "react";

export interface FieldErrorProps {
  /** Referenced by the control's `aria-describedby` (see `describedBy`). */
  readonly id: string;
  /** The message; nothing renders without one. */
  readonly children?: ReactNode;
  readonly className?: string;
}

/** A field's error under its control, announced when it appears. */
export function FieldError({ id, children, className }: FieldErrorProps) {
  if (children === undefined || children === null || children === "")
    return null;

  return (
    <p
      id={id}
      role="alert"
      className={cn("text-[13px] font-medium text-danger", className)}
    >
      {children}
    </p>
  );
}
