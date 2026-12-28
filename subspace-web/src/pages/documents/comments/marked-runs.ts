import { MarkButtons } from "./MarkButtons.tsx";
import { MarkedRun } from "./MarkedRun.tsx";

import type { TextRuns } from "@/components/content/index.ts";

/** Draws a document's text with the marks that `ThreadMarksContext` holds. */
export const markedRuns: TextRuns = { Run: MarkedRun, BeforeLink: MarkButtons };
