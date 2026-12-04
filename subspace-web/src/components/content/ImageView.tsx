import { cn } from "cn";
import { useEffect, useEffectEvent, useState } from "react";

import { fitScaleFor, zoomPercent } from "./image-zoom.ts";
import { useObjectUrl } from "./use-object-url.ts";

import type { RefObject } from "react";

export interface ImageViewProps {
  /** The file's URL, the key of its object URL. */
  readonly fileKey: string;
  readonly blob: Blob;
  readonly contentType: string;
  readonly title: string;
  /** The zoom, or null for Fit. */
  readonly zoom: number | null;
  readonly onFitScale: (scale: number) => void;
  /** A click on the image: Fit to 100%, or back to Fit. */
  readonly onToggle: () => void;
  readonly regionRef: RefObject<HTMLElement | null>;
}

/**
 * An image (the stage behind it is a checkerboard). Fitted, it fills the stage without going
 * above its own size; zoomed, it shows at its width times the zoom and its
 * region scrolls and takes focus. SVG shows through a `data:` URL.
 */
export function ImageView({
  fileKey,
  blob,
  contentType,
  title,
  zoom,
  onFitScale,
  onToggle,
  regionRef,
}: ImageViewProps) {
  const url = useObjectUrl(fileKey, blob, contentType);
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const reportFit = useEffectEvent(onFitScale);

  useEffect(() => {
    const element = regionRef.current;

    if (element === null || natural === undefined) return;

    function measure() {
      if (element === null || natural === undefined) return;

      reportFit(
        fitScaleFor(natural, {
          width: element.clientWidth,
          height: element.clientHeight,
        }),
      );
    }

    measure();

    if (!("ResizeObserver" in globalThis)) return;

    const observer = new ResizeObserver(measure);

    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, [natural, regionRef]);

  return (
    <section
      ref={regionRef}
      aria-label={zoom === null ? title : `${title} at ${zoomPercent(zoom)}`}
      tabIndex={zoom === null ? -1 : 0}
      data-zoomed={zoom === null ? undefined : ""}
      className={cn(
        "flex size-full p-3 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring sm:p-6",
        zoom === null
          ? "items-center justify-center overflow-hidden"
          : "overflow-auto",
      )}
    >
      {url === null ? null : (
        // A click toggles the zoom. The button stays out of the tab order: the
        // keyboard has the toolbar and +, - and 0.
        <button
          type="button"
          tabIndex={-1}
          aria-label={zoom === null ? `Zoom in on ${title}` : `Fit ${title}`}
          onClick={onToggle}
          className={cn(
            "shrink-0 p-0",
            zoom === null
              ? "flex size-full items-center justify-center"
              : "m-auto block",
          )}
        >
          <img
            src={url}
            alt={title}
            onLoad={(event) => {
              setNatural({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              });
            }}
            style={
              zoom === null || natural === undefined
                ? undefined
                : { width: natural.width * zoom, maxWidth: "none" }
            }
            className={cn(
              "block",
              "shadow-md",
              zoom === null
                ? "max-h-full max-w-full cursor-zoom-in object-contain"
                : "h-auto cursor-zoom-out",
            )}
          />
        </button>
      )}
    </section>
  );
}
