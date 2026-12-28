import { useRef, useState } from "react";

import { openDialog } from "./open-dialog.ts";

import type { DragEvent } from "react";

function carriesFiles(event: DragEvent) {
  return event.dataTransfer.types.includes("Files");
}

/** React also passes on events from a dialog opened inside the element. */
function isForElement(event: DragEvent) {
  const dialog = openDialog();

  return (
    carriesFiles(event) &&
    (dialog === undefined || dialog.contains(event.currentTarget))
  );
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
      if (!enabled || !isForElement(event)) return;

      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    handleDragOver: (event: DragEvent) => {
      // Without this, here and on entering, the element gets no drop.
      if (isForElement(event)) event.preventDefault();
    },
    handleDragLeave: (event: DragEvent) => {
      if (depth.current === 0 || !carriesFiles(event)) return;

      depth.current -= 1;

      if (depth.current <= 0) end();
    },
    handleDrop: (event: DragEvent) => {
      end();

      if (!isForElement(event)) return;

      event.preventDefault();

      if (enabled) onFiles([...event.dataTransfer.files]);
    },
  };
}
