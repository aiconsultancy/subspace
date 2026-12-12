import { useState } from "react";

/** Keeps the previous cursors so the person can page back through the archive. */
export function useCursorHistory() {
  const [history, setHistory] = useState<readonly string[]>([]);

  return {
    cursor: history.at(-1),
    hasPrevious: history.length > 0,
    handlePrevious: () => {
      setHistory((pages) => pages.slice(0, -1));
    },
    next: (cursor: string) => {
      setHistory((pages) => [...pages, cursor]);
    },
  };
}

export type CursorHistory = ReturnType<typeof useCursorHistory>;
