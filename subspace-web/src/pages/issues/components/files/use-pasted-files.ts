import { useEffect, useEffectEvent } from "react";

import { pastedFileName } from "@/lib/files/attachment-rules.ts";

import type { RefObject } from "react";

const fields =
  "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

const dialogs = "dialog, [role='dialog']";

/**
 * A paste belongs to its page or dialog. A field keeps the paste unless
 * it is in the form that accepts files-only pastes.
 */
function takesPaste(
  target: EventTarget | null,
  where: PasteScope,
  filesInFields: HTMLElement | null,
) {
  const element = target instanceof Element ? target : document.activeElement;

  // An open confirmation covers its page or drawer, and takes no files itself.
  if (document.querySelector("[role='alertdialog']") !== null) return false;

  if (Boolean(element?.closest(dialogs)) !== (where === "dialog")) return false;

  const field = element?.closest(fields);

  return !field || filesInFields?.contains(field) === true;
}

/** Whose files a paste is for: the page's, or an open dialog's. */
export type PasteScope = "page" | "dialog";

/**
 * While `enabled`, files pasted (a screenshot, say) go to `onFiles`: on
 * the page outside any dialog, or with `where` "dialog" inside the open
 * dialog. A form can opt its own fields into files-only pastes.
 * Pasted screenshots get a dated name.
 */
export function usePastedFiles(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void,
  where: PasteScope = "page",
  filesInFields?: RefObject<HTMLElement | null>,
) {
  const handlePaste = useEffectEvent((event: ClipboardEvent) => {
    const clipboard = event.clipboardData;
    const pasted = [...(clipboard?.files ?? [])];

    const form =
      filesInFields !== undefined &&
      clipboard?.types.every((type) => type === "Files")
        ? filesInFields.current
        : null;

    if (
      event.defaultPrevented ||
      pasted.length === 0 ||
      !takesPaste(event.target, where, form)
    )
      return;

    event.preventDefault();

    const now = new Date();

    onFiles(
      pasted.map(
        (file) =>
          new File([file], pastedFileName(file.name, now), {
            type: file.type,
          }),
      ),
    );
  });

  useEffect(() => {
    if (!enabled) return;

    const listener = (event: ClipboardEvent) => {
      handlePaste(event);
    };

    document.addEventListener("paste", listener);

    return () => {
      document.removeEventListener("paste", listener);
    };
  }, [enabled]);
}
