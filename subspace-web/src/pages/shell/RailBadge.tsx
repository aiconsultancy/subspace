import type { ReactNode } from "react";

/** The count at the end of a rail item, with words for screen readers. */
export function RailBadge({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="ml-auto rounded-full bg-primary px-1.5 text-xs leading-5 font-semibold text-primary-foreground">
      {children}
      <span className="sr-only"> {label}</span>
    </span>
  );
}
