import { cn } from "cn";
import { Fragment } from "react";

import { useOneColumn } from "@/lib/hooks/use-one-column.ts";

import type { ReactNode } from "react";

export interface RecordLayoutProps {
  /** What stays on top: the title, and what the record waits for. */
  readonly top: ReactNode;
  readonly text: ReactNode;
  /** A `RecordProperties`. */
  readonly properties: ReactNode;
}

/**
 * An issue's or a decision's page: its properties beside the text, or between
 * the top and the text where there is one column. The order is also that of
 * the keyboard, and turning a tablet keeps the state of every part.
 */
export function RecordLayout({ top, text, properties }: RecordLayoutProps) {
  const oneColumn = useOneColumn();
  const main = <Fragment key="text">{text}</Fragment>;
  const aside = <Fragment key="properties">{properties}</Fragment>;

  return (
    <div
      className={cn(
        "grid items-start gap-x-6 gap-y-4",
        oneColumn
          ? "grid-cols-1"
          : "grid-cols-[minmax(0,1fr)_300px] grid-rows-[auto_1fr]",
      )}
    >
      {top}
      {oneColumn ? [aside, main] : [main, aside]}
    </div>
  );
}
