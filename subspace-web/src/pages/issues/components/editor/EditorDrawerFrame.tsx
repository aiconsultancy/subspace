import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import type { ReactNode } from "react";

export interface EditorDrawerFrameProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined;
  /** True while closing would lose a filled-in draft (values or files). */
  readonly dirty: boolean;
  readonly caption: string;
  readonly title: string;
  /** The form the footer's submit button sends. */
  readonly formId: string;
  readonly question: string;
  readonly submitLabel: string;
  readonly submitting: boolean;
  readonly children: ReactNode;
}

/**
 * The issue editor's drawer, footer and discard question: closing or
 * leaving with a filled-in draft asks first (see `useDiscardGuard`).
 */
export function EditorDrawerFrame({
  open,
  onClose,
  onCloseAutoFocus,
  dirty,
  caption,
  title,
  formId,
  question,
  submitLabel,
  submitting,
  children,
}: EditorDrawerFrameProps) {
  const guard = useDiscardGuard({ dirty, onClose });

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) guard.handleClose();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      size="lg"
      caption={caption}
      title={title}
      footer={
        <FormFooter
          formId={formId}
          guard={guard}
          question={question}
          submitLabel={submitLabel}
          submitting={submitting}
        />
      }
    >
      {children}
    </Drawer>
  );
}
