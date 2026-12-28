import { useEffect, useRef } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { FieldError } from "@/components/patterns/FieldError.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { Input } from "@/components/ui/input.tsx";
import { showInView } from "@/lib/focus-in-view.ts";

import { DocumentText } from "@/pages/documents/DocumentText.tsx";
import { DocumentTypeField } from "@/pages/documents/DocumentTypeField.tsx";

import type { TemplateForm, TemplateText } from "./use-template-form.ts";

interface TemplateFieldsProps {
  readonly formId: string;
  readonly form: TemplateForm;
  /** The fields keep the focus but can't change until the API has answered. */
  readonly saving: boolean;
  readonly onSave: (text: TemplateText) => void;
}

const titleId = "template-title";

/** A template's title, type and text. The title has the focus when they open. */
export function TemplateFields({
  formId,
  form,
  saving,
  onSave,
}: TemplateFieldsProps) {
  const { titleError, summary } = form;
  const titleInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    titleInput.current?.focus();
  }, []);

  return (
    <form
      id={formId}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();

        if (form.title.trim() === "") titleInput.current?.focus();

        const text = form.complete();

        if (text && !saving) onSave(text);
      }}
    >
      {summary === null ? null : (
        <div ref={showInView}>
          <Callout tone="error">{summary}</Callout>
        </div>
      )}
      <FormField id={titleId} label="Title" error={titleError}>
        <Input
          id={titleId}
          ref={titleInput}
          placeholder="Name this template"
          maxLength={200}
          value={form.title}
          readOnly={saving}
          aria-invalid={invalidWith(titleError)}
          aria-describedby={describedBy(titleError && `${titleId}-error`)}
          onChange={(event) => {
            form.setTitle(event.target.value);
          }}
        />
      </FormField>
      <DocumentTypeField
        id="template-type"
        value={form.typeId}
        saved={form.savedTypeId}
        error={form.typeError}
        disabled={saving}
        onChange={form.handleType}
      />
      <DocumentText
        content={form.content}
        readOnly={saving}
        onChange={form.handleContent}
      />
      <FieldError id="template-content-error">{form.contentError}</FieldError>
    </form>
  );
}
