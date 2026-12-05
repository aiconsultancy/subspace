import { useEffect, useEffectEvent, useLayoutEffect } from "react";

import { useServices } from "@/app/services-context.ts";

import { closeFileViewer, restoreViewerFocus } from "./file-viewer-store.ts";
import { useOnNavigate } from "./use-on-navigate.ts";
import { viewerKeyAction } from "./viewer-keys.ts";

import type { RefObject } from "react";
import type { ViewerKeyAction } from "./viewer-keys.ts";

/**
 * Shows the viewer's dialog as modal with focus on Close, closes it on a
 * click on the backdrop, sends the keys
 * the viewer acts on to `onAction` (zoom keys only when `image`), and
 * closes the viewer on any navigation or access reset.
 */
export function useViewerDialog(
  dialog: RefObject<HTMLDialogElement | null>,
  closeButton: RefObject<HTMLButtonElement | null>,
  image: boolean,
  onAction: (action: ViewerKeyAction) => void,
) {
  const services = useServices();

  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const action = viewerKeyAction(event, target, image);

    if (action === null) return;

    event.preventDefault();
    onAction(action);
  });

  // A layout effect: the dialog must close before it leaves the page, for focus to return.
  useLayoutEffect(() => {
    const element = dialog.current;

    if (element === null) return;

    if (!element.open) element.showModal();
    closeButton.current?.focus();
    element.addEventListener("click", closeOnBackdrop);

    return () => {
      element.removeEventListener("click", closeOnBackdrop);
      element.close();
      restoreViewerFocus();
    };
  }, [dialog, closeButton]);

  useEffect(() => services.accessResets.register(closeFileViewer), [services]);

  useOnNavigate(true, closeFileViewer);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!event.defaultPrevented) handleKey(event);
    }

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}

/**
 * Closes the viewer on a click on the backdrop: a click on the dialog
 * element itself that lands outside its box. Escape and Close are the
 * keyboard's ways out.
 */
function closeOnBackdrop(event: MouseEvent) {
  const element = event.currentTarget;

  if (!(element instanceof HTMLDialogElement) || event.target !== element)
    return;

  const box = element.getBoundingClientRect();

  const inside =
    event.clientX >= box.left &&
    event.clientX <= box.right &&
    event.clientY >= box.top &&
    event.clientY <= box.bottom;

  if (!inside) closeFileViewer();
}
