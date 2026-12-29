import { useThreadMarks } from "./thread-marks.ts";

import type { TextRange } from "@/lib/markdown/source-positions.ts";

/**
 * A button for each mark that starts in `within`, for the keyboard and for
 * screen readers. It has no text, so that copied text stays as it is, and it
 * shows as the mark, which is drawn as the active one while it has the focus.
 */
export function MarkButtons({ within }: { readonly within: TextRange }) {
  const { marks, onReach, onOpen } = useThreadMarks();

  return marks
    .filter(({ start }) => within.start <= start && start < within.end)
    .map(({ id, label }) => (
      // Holds the button where the mark is, also in code that scrolls.
      <span key={id} className="relative select-none">
        <button
          type="button"
          data-mark={id}
          aria-label={label}
          className="sr-only"
          onFocus={() => {
            onReach(id);
          }}
          onClick={() => {
            onOpen(id);
          }}
        />
      </span>
    ));
}
