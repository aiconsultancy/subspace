import type { ReactNode } from "react";

export interface FieldHelpProps {
  readonly id: string;
  readonly children: ReactNode;
}

/** A hint under a field, referenced by its `aria-describedby`. */
export function FieldHelp({ id, children }: FieldHelpProps) {
  return (
    <p id={id} className="text-xs text-muted-foreground">
      {children}
    </p>
  );
}
