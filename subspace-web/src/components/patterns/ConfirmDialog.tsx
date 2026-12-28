import { AlertDialog } from "radix-ui";
import { useRef } from "react";

import { Button } from "@/components/ui/button.tsx";

import type { MouseEvent, ReactNode } from "react";

interface ConfirmDialogProps {
  readonly open: boolean;
  readonly question: string;
  readonly description: ReactNode;
  /** Why the last try failed. It is not read out here: a toast does that. */
  readonly problem?: string | null;
  readonly cancel: string;
  readonly confirm: string;
  readonly onCancel: () => void;
  readonly onConfirm: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly busy?: boolean;
  /** Sends focus elsewhere; by default it goes back to what had it, else to the page. */
  readonly onCloseAutoFocus?: (event: Event) => void;
}

/** As after a change of page, but not behind a drawer. */
function focusPage() {
  const page = document.querySelector<HTMLElement>("#main");

  if (page?.closest("[aria-hidden='true']") === null)
    page.focus({ preventScroll: true });
}

/** Asks before an action that cannot be undone. */
export function ConfirmDialog({
  open,
  question,
  description,
  problem = null,
  cancel,
  confirm,
  onCancel,
  onConfirm,
  busy = false,
  onCloseAutoFocus,
}: ConfirmDialogProps) {
  const opener = useRef<Element>(null);

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-50 bg-overlay" />
        <AlertDialog.Content
          className="fixed inset-x-0 top-[62px] z-50 mx-auto flex w-[min(360px,100vw-32px)] flex-col gap-4 rounded-lg border border-line bg-background p-6 shadow-lg"
          onOpenAutoFocus={() => {
            opener.current = document.activeElement;
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);

            // The next page, or whatever else took focus since, keeps it.
            if (
              event.defaultPrevented ||
              document.activeElement !== document.body
            )
              return;

            event.preventDefault();

            if (opener.current instanceof HTMLElement) opener.current.focus();

            // What asked can be off or gone once the action is confirmed.
            if (document.activeElement === document.body) focusPage();
          }}
        >
          <AlertDialog.Title className="text-heading font-semibold text-strong">
            {question}
          </AlertDialog.Title>
          <AlertDialog.Description className="text-[13px] text-foreground">
            {description}
          </AlertDialog.Description>
          {problem === null ? null : (
            <p className="text-[13px] font-medium text-danger">{problem}</p>
          )}
          <div className="flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button size="sm" variant="ghost">
                {busy ? "Close" : cancel}
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button
                size="sm"
                variant="destructive"
                className="aria-disabled:opacity-50"
                aria-disabled={busy}
                onClick={(event) => {
                  if (busy) event.preventDefault();
                  else onConfirm(event);
                }}
              >
                {confirm}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
