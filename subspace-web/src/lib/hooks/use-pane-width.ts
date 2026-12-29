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

// These keys identify panel types only. Keep an unsaved preference across
// channel changes when storage is disabled for this browser tab.
const unsavedWidths = new Map<string, number | null>();

function readWidth(key: string) {
  if (unsavedWidths.has(key)) return unsavedWidths.get(key) ?? null;

  const size = Number(readStored("local", key));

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

  const [preferred, setPreferred] = useState(
    () => new Map([[key, readWidth(key)]]),
  );

  const [preview, setPreview] = useState<number | null>(null);

  // Preserve choices for the entire visit even when the browser refuses storage.
  if (!preferred.has(key))
    setPreferred(new Map(preferred).set(key, readWidth(key)));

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
  const current = clamp(preferred.get(key) ?? fallback);
  const width = preview === null ? current : clamp(preview);

  const resize = (size: number | null) => {
    setPreview(null);

    const next = size === null ? null : clamp(size);

    // Pressing against a temporary window limit must not make it permanent.
    if (next === current) return;

    setPreferred(new Map(preferred).set(key, next));

    if (writeStored("local", key, next === null ? null : String(next)))
      unsavedWidths.delete(key);
    else unsavedWidths.set(key, next);
  };

  return {
    ref,
    available,
    width,
    fits: limit >= min,
    divider: { paneKey: key, side, min, max: limit, width, resize, setPreview },
  };
}
