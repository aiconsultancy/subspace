/**
 * Image zoom in the viewer. `null` is Fit: the whole image in the stage,
 * never above 100%. Zooming in from Fit goes to the next step above the
 * fitted scale; zooming out to a step at or below it returns to Fit.
 */

export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;

export const MAX_ZOOM = 4;

const EPSILON = 1e-6;

export function zoomIn(zoom: number | null, fitScale: number): number {
  const from = zoom ?? fitScale;

  return ZOOM_STEPS.find((step) => step > from + EPSILON) ?? MAX_ZOOM;
}

export function zoomOut(zoom: number | null, fitScale: number): number | null {
  if (zoom === null) return null;

  const lower = ZOOM_STEPS.findLast((step) => step < zoom - EPSILON);

  return lower === undefined || lower <= fitScale + EPSILON ? null : lower;
}

/** "150%". */
export function zoomPercent(zoom: number) {
  return `${Math.round(zoom * 100)}%`;
}

/** The scale that fits an image in a box, never above 1. */
export function fitScaleFor(
  natural: { readonly width: number; readonly height: number },
  box: { readonly width: number; readonly height: number },
) {
  if (natural.width <= 0 || natural.height <= 0) return 1;

  return Math.min(1, box.width / natural.width, box.height / natural.height);
}
