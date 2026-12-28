import { useRef } from "react";

import { Button } from "@/components/ui/button.tsx";
import { useCommentDraft } from "@/integrations/documents/comment-drafts.ts";
import { passageOf } from "@/lib/markdown/passages.ts";

import { useSelectedText } from "./use-selected-text.ts";

import type { RefObject } from "react";
import type { PassageProblem } from "@/lib/markdown/passages.ts";
import type { SourcePositions } from "@/lib/markdown/source-positions.ts";
import type { SelectedText } from "./selected-text.ts";

const reasons: Readonly<Record<PassageProblem, string>> = {
  long: "This is too long to quote.",
  repeated: "This can’t be told apart from the same text elsewhere.",
  unplaced: "This can’t be quoted.",
};

/** Under the end of the selection, by its place in `frame`, which it never leaves. */
function placeUnder({ range }: SelectedText, frame: Element | null) {
  const outer = frame?.getBoundingClientRect();

  // A selection to the start of the next paragraph ends in an empty box.
  const end = [...range.getClientRects()].findLast(({ width }) => width > 0);

  if (!outer || !end) return { top: 0, left: "0%", transform: "none" };

  const along = Math.min(
    Math.max((end.right - outer.left) / outer.width, 0),
    1,
  );

  const percent = `${String(Math.round(along * 100))}%`;

  return {
    top: Math.min(end.bottom - outer.top, outer.height) + 8,
    left: percent,
    transform: `translateX(-${percent})`,
  };
}

interface SelectionOfferProps {
  readonly text: RefObject<HTMLElement | null>;
  readonly positions: SourcePositions;
  readonly documentId: string;
  /** The revision of the text. */
  readonly revision: number;
  /** Moves to the form, which has the passage. */
  readonly onComment: () => void;
}

/** Offers a comment on what is selected in the text, or else on the whole document. */
export function SelectionOffer({
  text,
  positions,
  documentId,
  revision,
  onComment,
}: SelectionOfferProps) {
  const offer = useRef<HTMLDivElement>(null);
  const [selected, clear] = useSelectedText(text, offer);

  const { draft, change } = useCommentDraft(documentId, { on: "document" });

  if (selected === null) return null;

  const passage =
    selected.text === null ? "unplaced" : passageOf(positions, selected.text);

  const problem = typeof passage === "string" ? reasons[passage] : null;

  return (
    <div
      ref={offer}
      style={placeUnder(selected, text.current)}
      className="absolute z-10 flex w-max max-w-full flex-wrap items-center gap-2 rounded-md border border-line bg-popover p-1.5 shadow-md"
    >
      {problem === null ? null : (
        <p className="px-1 text-[13px] text-popover-foreground">{problem}</p>
      )}
      <Button
        size="sm"
        aria-label={
          problem === null ? "Comment on the selected text" : undefined
        }
        // A comment on its way keeps the quote that it was sent with.
        disabled={draft?.sending}
        // Keeps the selection until the comment has its quote.
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        onClick={() => {
          clear();
          // What was typed stays.
          change({
            passage:
              typeof passage === "string"
                ? null
                : { ...passage, revisionNumber: revision },
          });
          onComment();
        }}
      >
        {problem === null ? "Comment" : "Comment on the document"}
      </Button>
    </div>
  );
}
