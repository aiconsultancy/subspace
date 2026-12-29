import { useRef, useState } from "react";

import { carriesFiles } from "@/lib/files/stray-files.ts";

import { openDialog } from "./open-dialog.ts";

import type { DragEvent } from "react";

/**
 * Takes files dropped on an element while `enabled`, and says while files
 * are dragged over it. Entering and leaving its children fire too, so it
 * counts them. React also passes on events from a dialog opened inside the
 * element, whose files are not for it. The app refuses what it leaves alone.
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

  const takes = (event: DragEvent) => {
    const dialog = openDialog();

    return (
      enabled &&
      carriesFiles(event.dataTransfer) &&
      (dialog === undefined || dialog.contains(event.currentTarget))
    );
  };

  return {
    dragging: enabled && dragging,
    handleDragEnter: (event: DragEvent) => {
      if (!takes(event)) return;

      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    handleDragOver: (event: DragEvent) => {
      // Without this, here and on entering, the element gets no drop.
      if (takes(event)) event.preventDefault();
    },
    handleDragLeave: (event: DragEvent) => {
      if (depth.current === 0 || !carriesFiles(event.dataTransfer)) return;

      depth.current -= 1;

      if (depth.current <= 0) end();
    },
    handleDrop: (event: DragEvent) => {
      end();

      if (!takes(event)) return;

      event.preventDefault();
      onFiles([...event.dataTransfer.files]);
    },
  };
}
