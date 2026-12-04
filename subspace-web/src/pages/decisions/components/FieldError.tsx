import { cn } from "cn";

import type { ReactNode } from "react";

export interface FieldErrorProps {
  readonly id: string;
  readonly children: ReactNode;
  readonly className?: string;
}

/** A field's error, announced when it appears. */
export function FieldError({ id, children, className }: FieldErrorProps) {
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
