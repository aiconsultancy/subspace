import { useCallback, useEffect, useRef, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { clearRecentSearches } from "@/lib/search-recents.ts";

const modal =
  'dialog[open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

const editor =
  'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])';

export function useSearchModal(supported: boolean) {
  const { accessResets } = useServices();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  const show = useCallback(() => {
    opener.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setOpen(true);
  }, []);

  useEffect(() => {
    if (!supported) return;

    return accessResets.register(() => {
      clearRecentSearches();
      setOpen(false);
    });
  }, [accessResets, supported]);

  useEffect(() => {
    if (!supported) return;

    const handle = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey
      )
        return;

      const command =
        (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k";

      const inEditor =
        event.target instanceof Element &&
        event.target.closest(editor) !== null;

      const slash =
        event.key === "/" && !event.metaKey && !event.ctrlKey && !inEditor;

      if ((!command && !slash) || (!open && document.querySelector(modal)))
        return;

      event.preventDefault();

      if (open) {
        if (command) setOpen(false);
      } else {
        show();
      }
    };

    globalThis.addEventListener("keydown", handle);

    return () => {
      globalThis.removeEventListener("keydown", handle);
    };
  }, [open, show, supported]);

  return {
    open: supported && open,
    onOpenChange: (next: boolean) => {
      if (next) show();
      else setOpen(false);
    },
    restoreFocus: (event: Event) => {
      event.preventDefault();

      if (opener.current?.isConnected) opener.current.focus();
    },
  };
}
