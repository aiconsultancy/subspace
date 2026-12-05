import { useEffect } from "react";
import { createPortal } from "react-dom";

import { releaseFileViewer, useFileViewer } from "./file-viewer-store.ts";
import { FileViewer } from "./FileViewer.tsx";

export interface FileViewerHostProps {
  /** The component that may open the viewer. */
  readonly owner: string;
}

/**
 * Renders the viewer on `<body>` while `owner` holds it, and closes it
 * when the owner leaves the page.
 */
export function FileViewerHost({ owner }: FileViewerHostProps) {
  const state = useFileViewer();

  useEffect(
    () => () => {
      releaseFileViewer(owner);
    },
    [owner],
  );

  if (state?.owner !== owner) return null;

  return createPortal(
    <FileViewer items={state.items} index={state.index} />,
    document.body,
  );
}
