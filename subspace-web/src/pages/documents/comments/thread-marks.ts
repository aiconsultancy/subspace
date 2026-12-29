/** The marks of the threads in a document's text. */
import { createContext, use } from "react";

import type { TextRange } from "@/lib/markdown/source-positions.ts";

export interface ThreadMark extends TextRange {
  /** The thread's root comment. */
  readonly id: string;
  /** Names the mark for a screen reader. */
  readonly label: string;
}

interface ThreadMarks {
  readonly marks: readonly ThreadMark[];
  /** The thread that the person is at. */
  readonly active: string | null;
  readonly onReach: (id: string) => void;
  /** Shows the mark's thread. */
  readonly onOpen: (id: string) => void;
}

export const ThreadMarksContext = createContext<ThreadMarks | null>(null);

export function useThreadMarks() {
  const marks = use(ThreadMarksContext);

  if (marks === null) throw new Error("The text has no ThreadMarksContext.");

  return marks;
}

/** The parts of `run` between the starts and ends of marks, with the marks over each. */
export function cutRun(
  { start, end }: TextRange,
  marks: readonly ThreadMark[],
) {
  const over = marks.filter((mark) => mark.start < end && start < mark.end);

  const cuts = [start, ...over.flatMap((mark) => [mark.start, mark.end]), end]
    .filter((cut) => start <= cut && cut <= end)
    .toSorted((one, other) => one - other);

  return [...new Set(cuts)].slice(0, -1).map((from, index, starts) => {
    const to = starts[index + 1] ?? end;

    return {
      start: from,
      end: to,
      marks: over.filter((mark) => mark.start < to && from < mark.end),
    };
  });
}

/** The thread to show for a press where those of `ids` overlap: each in turn. */
export function nextThread(ids: readonly string[], active: string | null) {
  return ids[(ids.indexOf(active ?? "") + 1) % ids.length] ?? "";
}
