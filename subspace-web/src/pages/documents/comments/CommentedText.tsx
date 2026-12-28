import { useMemo, useRef } from "react";

import { PlacedText } from "@/components/content/index.ts";

import { MarkButtons } from "./MarkButtons.tsx";
import { MarkedRun } from "./MarkedRun.tsx";
import { SelectionOffer } from "./SelectionOffer.tsx";
import { ThreadMarksContext, nextThread } from "./thread-marks.ts";

import type { MouseEvent } from "react";
import type { PlacedMarkdown } from "@/lib/markdown/render-markdown.ts";
import type { DocumentComments } from "./use-document-comments.ts";

const runs = { Run: MarkedRun, BeforeLink: MarkButtons };

interface CommentedTextProps {
  readonly rendered: PlacedMarkdown;
  readonly comments: DocumentComments;
}

/** The latest text of a document, with its open threads marked in it. */
export function CommentedText({ rendered, comments }: CommentedTextProps) {
  const text = useRef<HTMLDivElement>(null);
  const { marks, active, readOnly, reach, showThread } = comments;

  const context = useMemo(
    () => ({ marks, active, onReach: reach, onOpen: showThread }),
    [marks, active, reach, showThread],
  );

  const handlePress = ({ target }: MouseEvent) => {
    if (
      !(target instanceof Element) ||
      // A link in a mark stays a link, and the end of a selection is no press.
      target.closest("a, button") !== null ||
      document.getSelection()?.isCollapsed === false
    )
      return;

    const mark = target.closest<HTMLElement>("[data-threads]");

    if (mark === null) return;

    const threads = (mark.dataset["threads"] ?? "").split(" ");

    showThread(nextThread(threads, active));
  };

  return (
    <div className="relative">
      {/* First, so that Tab gets there from the page without a stop at each mark. */}
      {readOnly === null ? (
        <SelectionOffer
          key={comments.revision}
          text={text}
          positions={rendered.positions}
          documentId={comments.documentId}
          revision={comments.revision}
          onComment={comments.handleStart}
        />
      ) : null}
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Each mark has a button of its own for the keyboard. */}
      <div ref={text} onClick={handlePress}>
        <ThreadMarksContext value={context}>
          <PlacedText rendered={rendered} runs={runs} />
        </ThreadMarksContext>
      </div>
    </div>
  );
}
