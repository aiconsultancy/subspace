import { useEffect, useEffectEvent } from "react";

import { pastedFileName } from "@/lib/files/attachment-rules.ts";

const fields =
  "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

const dialogs = "dialog, [role='dialog']";

/**
 * True for a paste the page's or a dialog's files take: not one into a
 * field, which keeps it, and only from inside a dialog for a dialog's
 * files (or from outside one for the page's).
 */
function takesPaste(target: EventTarget | null, where: PasteScope) {
  if (!(target instanceof Element)) return where === "page";

  if (target.closest(fields) !== null) return false;

  return (target.closest(dialogs) !== null) === (where === "dialog");
}

/** Whose files a paste is for: the page's, or an open dialog's. */
export type PasteScope = "page" | "dialog";

/**
 * While `enabled`, files pasted (a screenshot, say) go to `onFiles`: on
 * the page outside any dialog, or with `where` "dialog" inside the open
 * dialog, but never into a field. Pasted screenshots get a dated name.
 */
export function usePastedFiles(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void,
  where: PasteScope = "page",
) {
  const handlePaste = useEffectEvent((event: ClipboardEvent) => {
    const pasted = [...(event.clipboardData?.files ?? [])];

    if (pasted.length === 0 || !takesPaste(event.target, where)) return;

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
