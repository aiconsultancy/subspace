import { useRef, useState } from "react";

import type { DragEvent } from "react";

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

  const carriesFiles = (event: DragEvent) =>
    enabled && event.dataTransfer.types.includes("Files");

  const end = () => {
    depth.current = 0;
    setDragging(false);
  };

  return {
    dragging,
    handleDragEnter: (event: DragEvent) => {
      if (!carriesFiles(event)) return;

      depth.current += 1;
      setDragging(true);
    },
    handleDragOver: (event: DragEvent) => {
      // Without this the browser opens a dropped file instead.
      if (carriesFiles(event)) event.preventDefault();
    },
    handleDragLeave: (event: DragEvent) => {
      if (!carriesFiles(event)) return;

      depth.current -= 1;

      if (depth.current <= 0) end();
    },
    handleDrop: (event: DragEvent) => {
      if (!carriesFiles(event)) return;

      event.preventDefault();
      end();
      onFiles([...event.dataTransfer.files]);
    },
  };
}
