/** Test helper: a document's text with marks in it, between two other paragraphs. */
import { screen } from "@testing-library/react";
import { vi } from "vitest";

import { renderContent } from "@/components/content/content-test-render.tsx";
import { PlacedText } from "@/components/content/index.ts";
import { renderPlacedMarkdown } from "@/lib/markdown/render-markdown.ts";
import { compileRefPattern } from "@/lib/refs/ref-pattern.ts";

import { MarkButtons } from "./MarkButtons.tsx";
import { MarkedRun } from "./MarkedRun.tsx";
import { ThreadMarksContext } from "./thread-marks.ts";

const runs = { Run: MarkedRun, BeforeLink: MarkButtons };
const refPattern = compileRefPattern(["WEB"]);

/** Marks each of `marked` in the text, which it gives with the element that holds it. */
export async function renderMarkedText(
  markdown: string,
  marked: readonly string[],
) {
  const rendered = renderPlacedMarkdown(markdown, {
    refPattern,
    fileImages: "inline",
  });

  const { text } = rendered.positions;

  const marks = marked.map((words, index) => {
    const start = text.indexOf(words);

    return {
      id: `thread-${String(index)}`,
      label: words,
      start,
      end: start + words.length,
    };
  });

  const context = {
    marks,
    active: null,
    onReach: vi.fn<(id: string) => void>(),
    onOpen: vi.fn<(id: string) => void>(),
  };

  await renderContent(
    <>
      <p>Before it</p>
      <ThreadMarksContext value={context}>
        <div data-testid="text">
          <PlacedText rendered={rendered} runs={runs} />
        </div>
      </ThreadMarksContext>
      <p>After it</p>
    </>,
  );

  return { root: screen.getByTestId("text"), text };
}
