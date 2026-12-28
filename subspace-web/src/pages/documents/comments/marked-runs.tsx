import { MarkButtons } from "./MarkButtons.tsx";
import { MarkedRun } from "./MarkedRun.tsx";

import type { TextRuns } from "@/components/content/index.ts";

/** Draws a document's text with the marks of `ThreadMarksContext`. */
export const markedRuns: TextRuns = {
  draw: ({ start, end, linked, children }, key) => (
    <MarkedRun key={key} start={start} end={end} linked={linked}>
      {children}
    </MarkedRun>
  ),
  beforeLink: (link) => <MarkButtons within={link} />,
};
