import { useRef, useState } from "react";

import type { DragEvent } from "react";

function carriesFiles(event: DragEvent) {
  return event.dataTransfer.types.includes("Files");
}

/**
 * Takes files dropped on an element while `enabled`, and says while files
 * are dragged over it. Entering and leaving its children fire too, so it
 * counts them.
 */
export function useFileDrop(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void,
  preventWhenDisabled = false,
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
      if ((enabled || preventWhenDisabled) && carriesFiles(event))
        event.preventDefault();
    },
    handleDragLeave: (event: DragEvent) => {
      if (depth.current === 0 || !carriesFiles(event)) return;

      depth.current -= 1;

      if (depth.current <= 0) end();
    },
    handleDrop: (event: DragEvent) => {
      if ((!enabled && !preventWhenDisabled) || !carriesFiles(event)) return;

      event.preventDefault();
      end();

      if (enabled) onFiles([...event.dataTransfer.files]);
    },
  };
}
