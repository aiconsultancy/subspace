import { useEffect, useRef } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { NewDocumentType } from "./NewDocumentType.tsx";
import { StartFrom } from "./StartFrom.tsx";
import { projectLabel } from "./use-document-home.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { NewDocumentForm } from "./use-new-document.ts";

interface NewDocumentFieldsProps {
  readonly formId: string;
  readonly form: NewDocumentForm;
  readonly homes: readonly Project[] | undefined;
}

const homeId = "new-document-home";
const titleId = "new-document-title";

/** The new document's home, what it starts from, its title and its type. The title has the focus when they open. */
export function NewDocumentFields({
  formId,
  form,
  homes,
}: NewDocumentFieldsProps) {
  const { titleError } = form;
  const titleInput = useRef<HTMLInputElement>(null);
  const startFrom = useRef<HTMLFieldSetElement>(null);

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
        else if (form.start.body === null)
          startFrom.current?.querySelector("input")?.focus();

        form.submit();
      }}
    >
      {form.summary === null ? null : (
        <Callout tone="error">{form.summary}</Callout>
      )}
      {homes === undefined ? null : (
        <FormField id={homeId} label="Home">
          <NativeSelect
            id={homeId}
            value={form.home.id}
            onChange={(event) => {
              const home = homes.find(({ id }) => id === event.target.value);

              if (home) form.setHome(home);
            }}
          >
            {homes.map((home) => (
              <option key={home.id} value={home.id}>
                {projectLabel(home)}
              </option>
            ))}
          </NativeSelect>
        </FormField>
      )}
      <StartFrom
        ref={startFrom}
        start={form.start}
        error={form.templateError}
      />
      <FormField id={titleId} label="Title" error={titleError}>
        <Input
          id={titleId}
          ref={titleInput}
          placeholder="Name this document"
          maxLength={200}
          value={form.title}
          aria-invalid={invalidWith(titleError)}
          aria-describedby={describedBy(titleError && `${titleId}-error`)}
          onChange={(event) => {
            form.setTitle(event.target.value);
          }}
        />
      </FormField>
      <NewDocumentType start={form.start} error={form.typeError} />
    </form>
  );
}
