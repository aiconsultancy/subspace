import { cn } from "cn";
import { Fragment } from "react";

import { MarkButtons } from "./MarkButtons.tsx";
import { cutRun, useThreadMarks } from "./thread-marks.ts";

import type { TextRun } from "@/components/content/index.ts";

/**
 * A run of the document's text, in parts where marks start and end. Each part
 * carries its place, from which a selection is read: `data-text` is where it
 * starts, and `data-end` where it ends when it stands for its text as a whole.
 */
export function MarkedRun({ start, end, linked, children }: TextRun) {
  const { marks, active } = useThreadMarks();
  const text = typeof children === "string" ? children : null;

  const parts =
    text === null
      ? [
          {
            start,
            end,
            marks: marks.filter((mark) => mark.start < end && start < mark.end),
          },
        ]
      : cutRun({ start, end }, marks);

  return parts.map((part) => {
    const shown = text?.slice(part.start - start, part.end - start) ?? children;
    const wholeEnd = text === null ? end : undefined;

    if (part.marks.length === 0)
      return (
        <span key={part.start} data-text={part.start} data-end={wholeEnd}>
          {shown}
        </span>
      );

    return (
      <Fragment key={part.start}>
        {linked ? null : <MarkButtons within={part} />}
        <mark
          data-text={part.start}
          data-end={wholeEnd}
          data-threads={part.marks.map(({ id }) => id).join(" ")}
          className={cn(
            "cursor-pointer rounded-xs text-strong",
            part.marks.some(({ id }) => id === active)
              ? "bg-warning/40 outline-1 outline-primary outline-solid"
              : "bg-warning/20 hover:bg-warning/40",
          )}
        >
          {shown}
        </mark>
      </Fragment>
    );
  });
}
