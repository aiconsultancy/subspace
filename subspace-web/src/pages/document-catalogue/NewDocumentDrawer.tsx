import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import { NewDocumentFields } from "./NewDocumentFields.tsx";
import { useNewDocument } from "./use-new-document.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { NewDocumentTarget } from "./use-new-document.ts";

interface NewDocumentDrawerProps extends NewDocumentTarget {
  /** The projects to choose the home from; a child page has its parent's. */
  readonly homes?: readonly Project[];
  readonly onClose: () => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
}

const formId = "new-document-form";

/** Creates an empty document and opens it, ready to write. */
export function NewDocumentDrawer({
  project,
  parent,
  search,
  homes,
  onClose,
  onCloseAutoFocus,
}: NewDocumentDrawerProps) {
  const form = useNewDocument(
    { project, ...(parent && { parent }), ...(search && { search }) },
    onClose,
  );

  const guard = useDiscardGuard({
    dirty: form.dirty && !form.saving,
    onClose,
  });

  return (
    <Drawer
      open
      title={parent ? "New child page" : "New document"}
      caption={parent ? `Under ${parent.title}` : undefined}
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
      <NewDocumentFields formId={formId} form={form} homes={homes} />
    </Drawer>
  );
}
