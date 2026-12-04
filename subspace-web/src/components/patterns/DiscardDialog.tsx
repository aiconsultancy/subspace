import { AlertDialog } from "radix-ui";

import { Button } from "@/components/ui/button.tsx";

import type { DiscardGuard } from "./use-discard-guard.ts";

export interface DiscardDialogProps {
  readonly guard: DiscardGuard;
  /** The question, such as "Leave this page?". */
  readonly question: string;
}

/**
 * The discard question as a dialog, for a page's own draft (a drawer
 * puts `DiscardFooter` in its footer instead). It shows while the guard
 * asks: leaving the page with a filled-in draft.
 */
export function DiscardDialog({ guard, question }: DiscardDialogProps) {
  return (
    <AlertDialog.Root
      open={guard.asking}
      onOpenChange={(open) => {
        if (!open) guard.handleKeep();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-50 bg-overlay" />
        <AlertDialog.Content className="fixed inset-x-0 top-[62px] z-50 mx-auto flex w-[min(360px,100vw-32px)] flex-col gap-4 rounded-lg border border-line bg-background p-6 shadow-lg">
          <AlertDialog.Title className="text-heading font-semibold text-strong">
            {question}
          </AlertDialog.Title>
          <AlertDialog.Description className="text-[13px] text-foreground">
            What you entered is lost.
          </AlertDialog.Description>
          <div className="flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button size="sm" variant="ghost">
                Keep editing
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button
                size="sm"
                variant="destructive"
                onClick={guard.handleDiscard}
              >
                Discard
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
