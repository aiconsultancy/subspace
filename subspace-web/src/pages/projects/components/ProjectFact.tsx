import { cn } from "cn";

import type { ReactNode } from "react";

export interface ProjectFactProps {
  /** The column's heading, shown over the value where the table is stacked. */
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/** One value of a project in the projects table: a cell, or a labelled block where it is stacked. */
export function ProjectFact({ label, className, children }: ProjectFactProps) {
  return (
    <td
      data-label={label}
      className={cn(
        "border-t border-line px-3 py-2.5 align-middle",
        "@max-5xl:min-w-0 @max-5xl:border-t-0 @max-5xl:p-0 @max-5xl:before:mb-0.5 @max-5xl:before:block @max-5xl:before:text-xs @max-5xl:before:text-muted-foreground @max-5xl:before:content-[attr(data-label)]",
        className,
      )}
    >
      {children}
    </td>
  );
}
