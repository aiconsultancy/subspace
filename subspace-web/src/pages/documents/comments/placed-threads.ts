import {
  findPassage,
  passageSource,
  renderedRange,
} from "@/lib/markdown/passages.ts";
import { quoteText } from "@/lib/markdown/quote-text.ts";

import type { DocumentThread } from "@/integrations/documents/comments.ts";
import type {
  SourcePositions,
  TextRange,
} from "@/lib/markdown/source-positions.ts";

/** A thread, with the place of its passage in the document as it is now. */
export interface PlacedThread extends DocumentThread {
  /** The words of its passage; null for a comment on the whole document. */
  readonly words: string | null;
  /** The passage was in an older revision and is not in the latest. */
  readonly gone: boolean;
  /** Where the text on screen marks it; null for no mark. */
  readonly mark: TextRange | null;
}

/** A thread that is open, and that still has something to read. */
function isOpen({ root, replies }: DocumentThread) {
  return (
    !root.resolved &&
    [root, ...replies].some(({ deletedAt }) => deletedAt === null)
  );
}

/**
 * The threads in the order of the text: those with a passage in it, those
 * whose passage is gone, and those on the whole document, each oldest first.
 * Without `positions` the text on screen is not the latest, and has no marks.
 */
export function placeThreads(
  threads: readonly DocumentThread[],
  content: string,
  positions: SourcePositions | null,
): PlacedThread[] {
  const source = passageSource(content);

  return threads
    .map((thread) => {
      const { passage } = thread.root;
      const found = passage && findPassage(source, passage);

      const placed: PlacedThread = {
        ...thread,
        words: passage && quoteText(passage),
        gone: passage !== null && found === null,
        mark:
          found && positions && isOpen(thread)
            ? renderedRange(positions, found)
            : null,
      };

      const missing = passage ? source.length + 1 : source.length + 2;

      return { placed, place: found?.start ?? missing };
    })
    .toSorted((one, other) => one.place - other.place)
    .map(({ placed }) => placed);
}
