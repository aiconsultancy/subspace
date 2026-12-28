import { cn } from "cn";

import type { ReactNode } from "react";

const box =
  "w-full rounded-md border border-line bg-muted px-2.5 py-2 text-left text-[13px] wrap-anywhere text-muted-foreground";

interface PassageQuoteProps {
  readonly words: string;
  /** Moves to the passage; null when the text on screen has no mark for it. */
  readonly onShow: (() => void) | null;
  /** What to say under the quote. */
  readonly children?: ReactNode;
}

/** The words that a comment is about. A long quote is cut only where its passage can be read in the text. */
export function PassageQuote({ words, onShow, children }: PassageQuoteProps) {
  if (onShow)
    return (
      <button
        type="button"
        className={cn(
          box,
          "hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid",
        )}
        onClick={onShow}
      >
        <span className="sr-only">Show in the text: </span>
        <span className="line-clamp-6">“{words}”</span>
      </button>
    );

  return (
    <div className={box}>
      <p>“{words}”</p>
      {children}
    </div>
  );
}
