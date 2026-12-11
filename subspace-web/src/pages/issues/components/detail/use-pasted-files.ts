import { useEffect, useEffectEvent } from "react";

import { pastedFileName } from "@/lib/files/attachment-rules.ts";

/** True for a paste meant for a field or an open dialog, which keeps it. */
function pastedIntoSomethingElse(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false']), dialog, [role='dialog']",
    ) !== null
  );
}

/**
 * While `enabled`, files pasted on the page (a screenshot, say) go to
 * `onFiles`, unless the paste is into a field or a dialog. Pasted
 * screenshots are given a dated name.
 */
export function usePastedFiles(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void,
) {
  const handlePaste = useEffectEvent((event: ClipboardEvent) => {
    const pasted = [...(event.clipboardData?.files ?? [])];

    if (pasted.length === 0 || pastedIntoSomethingElse(event.target)) return;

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
