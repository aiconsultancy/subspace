import { useEffect, useEffectEvent, useRef, useState } from "react";

import { inDialog } from "./use-pasted-files.ts";

import type { DragEvent } from "react";

function carriesFiles(event: { readonly dataTransfer: DataTransfer | null }) {
  return event.dataTransfer?.types.includes("Files") === true;
}

/**
 * Takes files dropped on an element while `enabled`, and says while files
 * are dragged over it. Entering and leaving its children fire too, so it
 * counts them.
 */
export function useFileDrop(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void,
) {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);

  const end = () => {
    depth.current = 0;
    setDragging(false);
  };

  return {
    dragging: enabled && dragging,
    handleDragEnter: (event: DragEvent) => {
      if (!enabled || !carriesFiles(event)) return;

      depth.current += 1;
      setDragging(true);
    },
    handleDragOver: (event: DragEvent) => {
      // Without this the browser opens a dropped file instead.
      if (carriesFiles(event)) event.preventDefault();
    },
    handleDragLeave: (event: DragEvent) => {
      if (depth.current === 0 || !carriesFiles(event)) return;

      depth.current -= 1;

      if (depth.current <= 0) end();
    },
    handleDrop: (event: DragEvent) => {
      if (!carriesFiles(event)) return;

      event.preventDefault();
      end();

      if (enabled) onFiles([...event.dataTransfer.files]);
    },
  };
}

const dragEvents = [
  "dragstart",
  "dragend",
  "dragover",
  "dragleave",
  "drop",
] as const;

/**
 * While `enabled`, takes files dropped anywhere on the page, unless a form
 * takes them or a dialog is open, and says while files are dragged over it.
 */
export function usePageFileDrop(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void,
) {
  const [dragging, setDragging] = useState(false);
  // An image dragged from the page itself carries a file in some browsers.
  const ownDrag = useRef(false);

  const handleDrag = useEffectEvent((event: globalThis.DragEvent) => {
    if (event.type === "dragstart" || event.type === "dragend")
      ownDrag.current = event.type === "dragstart";

    // Leaving one element for another is still over the page.
    if (event.type === "dragleave" && event.relatedTarget) return;

    const taken =
      enabled &&
      !ownDrag.current &&
      !event.defaultPrevented &&
      !inDialog(document.activeElement) &&
      carriesFiles(event);

    setDragging(taken && event.type === "dragover");

    if (!taken) return;

    // Without this the browser opens a dropped file instead.
    event.preventDefault();

    if (event.type === "drop") onFiles([...(event.dataTransfer?.files ?? [])]);
  });

  useEffect(() => {
    const page = new AbortController();

    const listener = (event: globalThis.DragEvent) => {
      handleDrag(event);
    };

    for (const type of dragEvents)
      document.addEventListener(type, listener, { signal: page.signal });

    return () => {
      page.abort();
    };
  }, []);

  return enabled && dragging;
}
