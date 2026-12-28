import { Dialog } from "radix-ui";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";

import { DocumentPicker } from "./DocumentPicker.tsx";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface LinkDocumentsProps {
  readonly issue: IssueDetail;
  readonly linked: readonly DocumentListItem[];
}

/** The button that opens the picker, and its dialog: a full screen on a phone. */
export function LinkDocuments({ issue, linked }: LinkDocumentsProps) {
  const [open, setOpen] = useState(false);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button size="sm" variant="outline">
          Link documents
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-overlay" />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            // The search, not the Close button before it.
            event.preventDefault();

            if (event.currentTarget instanceof HTMLElement)
              event.currentTarget.querySelector("input")?.focus();
          }}
          className="fixed inset-x-0 top-[62px] z-50 mx-auto flex max-h-[calc(100dvh-124px)] w-[min(560px,100vw-32px)] flex-col rounded-lg border border-line bg-background shadow-lg max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:w-screen max-sm:rounded-none max-sm:border-0"
        >
          <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3 sm:px-6">
            <Dialog.Title className="pt-1 text-heading font-semibold text-strong">
              Link documents to {issue.identifier}
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button size="sm" variant="ghost" className="-mr-3">
                Close
              </Button>
            </Dialog.Close>
          </div>
          <DocumentPicker
            issue={issue}
            linked={linked}
            onClose={() => {
              setOpen(false);
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
