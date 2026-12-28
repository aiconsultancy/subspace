import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import { TemplateFields } from "./TemplateFields.tsx";

import type { TemplateForm, TemplateText } from "./use-template-form.ts";
import type { ReactNode } from "react";

interface TemplateDrawerProps {
  readonly title: string;
  /** Whose template it is. */
  readonly caption: string;
  readonly form: TemplateForm;
  /** Whether the fields show: not before there is a template to fill them. */
  readonly ready?: boolean;
  /** The person has something to decide before they can save. */
  readonly blocked?: boolean;
  /**
   * The version that the fields change. With another one they open again, in
   * Markdown, as the formatted editor may not be able to keep its text.
   */
  readonly version?: number | undefined;
  readonly saving: boolean;
  readonly submitLabel: string;
  /** What stands above the fields, or instead of them. */
  readonly children?: ReactNode;
  readonly onSave: (text: TemplateText) => void;
  readonly onClose: () => void;
}

const formId = "template-form";

/** Writes a template. It stays open until the API has answered, and keeps the text when it is refused. */
export function TemplateDrawer({
  title,
  caption,
  form,
  ready = true,
  blocked = false,
  version,
  saving,
  submitLabel,
  children,
  onSave,
  onClose,
}: TemplateDrawerProps) {
  const guard = useDiscardGuard({
    dirty: form.dirty,
    onClose: () => {
      if (!saving) onClose();
    },
  });

  return (
    <Drawer
      open
      size="lg"
      title={title}
      caption={caption}
      onOpenChange={(next) => {
        if (!next && !saving) guard.handleClose();
      }}
      footer={
        <FormFooter
          formId={formId}
          guard={guard}
          question="Discard your changes?"
          submitLabel={saving ? "Saving…" : submitLabel}
          submitting={saving || !ready || blocked}
        />
      }
    >
      <div className="flex flex-col gap-4">
        {children}
        {ready ? (
          <TemplateFields
            key={version}
            formId={formId}
            form={form}
            saving={saving}
            onSave={onSave}
          />
        ) : null}
      </div>
    </Drawer>
  );
}
