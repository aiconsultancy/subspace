import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import { NewDocumentFields } from "./NewDocumentFields.tsx";
import { useNewDocument } from "./use-new-document.ts";

import type { NewDocumentTarget } from "./use-new-document.ts";

interface NewDocumentDrawerProps {
  readonly target: NewDocumentTarget;
  readonly onClose: () => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
}

const formId = "new-document-form";

/** Creates an empty document and opens it, ready to write. It stays open until the API has answered. */
export function NewDocumentDrawer({
  target,
  onClose,
  onCloseAutoFocus,
}: NewDocumentDrawerProps) {
  const form = useNewDocument(target, onClose);
  const child = target.kind === "child";

  const guard = useDiscardGuard({
    dirty: form.dirty && !form.saving,
    onClose: () => {
      if (!form.saving) onClose();
    },
  });

  return (
    <Drawer
      open
      title={child ? "New child page" : "New document"}
      caption={child ? `Under ${target.parent.title}` : undefined}
      onOpenChange={(next) => {
        if (!next) guard.handleClose();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <FormFooter
          formId={formId}
          guard={guard}
          question="Discard this document?"
          submitLabel={form.saving ? "Creating…" : "Create document"}
          submitting={form.saving}
        />
      }
    >
      <NewDocumentFields
        formId={formId}
        form={form}
        homes={child ? undefined : target.homes}
      />
    </Drawer>
  );
}
