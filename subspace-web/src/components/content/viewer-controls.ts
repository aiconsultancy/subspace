import type { RefObject } from "react";

/** The image view's zoom, held by the viewer so the toolbar and keys share it. */
export interface ImageControls {
  /** The zoom factor, or null to fit the image to the stage. */
  readonly zoom: number | null;
  readonly onFitScale: (scale: number) => void;
  readonly onToggle: () => void;
  readonly region: RefObject<HTMLElement | null>;
}

/** The viewer's download of the current file. */
export interface FileDownload {
  readonly downloading: boolean;
  readonly onDownload: () => void;
}
