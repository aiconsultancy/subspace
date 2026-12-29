import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { ReactNode, RefObject } from "react";

/** Modal so the channel and its thread keep their drafts, selection and scroll. */
export function CrewDiffDialog({
  channel,
  rosterRefreshFailed,
  onClose,
  trigger,
  children,
}: {
  readonly channel: string;
  readonly rosterRefreshFailed: boolean;
  readonly onClose: () => void;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly children: ReactNode;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    const opener = trigger.current;

    if (!element) return;

    element.showModal();
    close.current?.focus();

    return () => {
      element.close();
      opener?.focus();
    };
  }, [trigger]);

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto max-h-[92dvh] w-[min(calc(100%-1rem),64rem)] max-w-none flex-col rounded-xl border border-line bg-background p-0 text-foreground shadow-xl backdrop:bg-overlay open:flex"
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-6">
        <h2
          id={title}
          className="min-w-0 wrap-anywhere text-heading font-semibold text-strong"
        >
          Crew diffs{" "}
          <span className="text-sm font-normal text-muted-foreground">
            {channel}
          </span>
        </h2>
        <Button
          ref={close}
          type="button"
          size="sm"
          variant="outline"
          onClick={onClose}
        >
          Close
        </Button>
      </header>
      <div className="min-h-0 overflow-y-auto p-4 sm:p-6">
        <RefreshNotice failed={rosterRefreshFailed} />
        {children}
      </div>
    </dialog>,
    document.body,
  );
}
