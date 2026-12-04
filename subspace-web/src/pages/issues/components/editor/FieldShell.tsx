import type { ReactNode } from "react";

export interface FieldShellProps {
  readonly label: string;
  readonly htmlFor: string;
  readonly children: ReactNode;
}

/** A visible label above a field's control, help and error. */
export function FieldShell({ label, htmlFor, children }: FieldShellProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label
        htmlFor={htmlFor}
        className="text-[13px] font-semibold text-foreground"
      >
        {label}
      </label>
      {children}
    </div>
  );
}
