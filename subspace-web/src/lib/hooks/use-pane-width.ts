import { useCallback, useState } from "react";

import { readStored, writeStored } from "@/lib/storage.ts";

interface PaneOptions {
  /** A stable local preference for this pane. */
  readonly key: string;
  readonly side: "left" | "right";
  /** Pixels, or a function of the space available to the two panes. */
  readonly initial: number | ((available: number) => number);
  readonly min: number;
  readonly max?: number;
  /** Space to leave the other pane, including any gap. */
  readonly reserve: number;
}

function readWidth(value: unknown) {
  const size = Number(value);

  return Number.isSafeInteger(size) && size > 0 ? size : null;
}

/**
 * Put ref on the common parent. A smaller window temporarily limits the
 * drawn width without forgetting the one the reader chose.
 */
export function usePaneWidth({
  key,
  side,
  initial,
  min,
  max,
  reserve,
}: PaneOptions) {
  const [available, setAvailable] = useState(0);

  const [preferred, setPreferred] = useState(() =>
    readWidth(readStored("local", key)),
  );

  const ref = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;

    const measure = () => {
      setAvailable(element.clientWidth);
    };

    measure();

    if (!("ResizeObserver" in globalThis)) return;
    const observer = new ResizeObserver(measure);

    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, []);

  const limit = Math.min(max ?? available, available - reserve);

  const clamp = (size: number) =>
    Math.max(min, Math.min(Math.round(size), limit));

  const fallback = typeof initial === "number" ? initial : initial(available);
  const width = clamp(preferred ?? fallback);

  const resize = (size: number | null, save: boolean) => {
    const next = size === null ? null : clamp(size);

    setPreferred(next);

    if (save) writeStored("local", key, next === null ? null : String(next));
  };

  return {
    ref,
    available,
    width,
    fits: limit >= min,
    divider: { side, min, max: limit, width, resize },
  };
}
