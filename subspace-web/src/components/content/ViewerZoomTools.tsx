import { Icon } from "@/components/patterns/Icon.tsx";

import { MAX_ZOOM, zoomPercent } from "./image-zoom.ts";

export interface ViewerZoomToolsProps {
  readonly zoom: number | null;
  readonly onZoomIn: () => void;
  readonly onZoomOut: () => void;
  /** Fit to 100%, or back to Fit. */
  readonly onToggle: () => void;
}

const ZOOM_BUTTON =
  "inline-flex h-[30px] min-w-[30px] items-center justify-center rounded-md px-1 text-foreground hover:bg-accent disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring";

/** Zoom out, Fit or the percentage, and zoom in, for images. */
export function ViewerZoomTools({
  zoom,
  onZoomIn,
  onZoomOut,
  onToggle,
}: ViewerZoomToolsProps) {
  return (
    <fieldset
      aria-label="Zoom"
      className="inline-flex items-center gap-0.5 rounded-lg border border-line p-0.5"
    >
      <button
        type="button"
        aria-label="Zoom out"
        title="Zoom out (-)"
        disabled={zoom === null}
        onClick={onZoomOut}
        className={ZOOM_BUTTON}
      >
        <Icon name="zoomOut" size={18} />
      </button>
      <button
        type="button"
        // Each name starts with the button's text (WCAG 2.5.3, label in name).
        aria-label={
          zoom === null
            ? "Fit. Show at actual size"
            : `${zoomPercent(zoom)}. Fit to the screen`
        }
        title={zoom === null ? "Actual size" : "Fit to the screen (0)"}
        onClick={onToggle}
        className={`${ZOOM_BUTTON} min-w-12 text-xs font-semibold tabular-nums`}
      >
        {zoom === null ? "Fit" : zoomPercent(zoom)}
      </button>
      <button
        type="button"
        aria-label="Zoom in"
        title="Zoom in (+)"
        disabled={zoom !== null && zoom >= MAX_ZOOM}
        onClick={onZoomIn}
        className={ZOOM_BUTTON}
      >
        <Icon name="zoomIn" size={18} />
      </button>
    </fieldset>
  );
}
