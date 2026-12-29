import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Input } from "@/components/ui/input.tsx";
import { useDocumentTypeChange } from "@/integrations/projects/document-types.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import type { DocumentType } from "@/integrations/projects/types.ts";

function focusInput(input: HTMLInputElement | null) {
  input?.focus();
}

export function NameForm({
  row,
  onClose,
}: {
  readonly row?: DocumentType;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(row?.name ?? "");
  const [version, setVersion] = useState(row?.version ?? 0);
  const write = useDocumentTypeChange();
  const busy = write.isPending;

  const stale =
    row &&
    (version !== row.version || isApiError(write.error, "versionConflict"));

  const error = write.error && toApiError(write.error);

  const fieldError = error
    ? splitFieldErrors(error, { name: "name" }).fields.name
    : undefined;

  const fieldId = `type-name-${row?.id ?? "new"}`;

  const blocked =
    busy || Boolean(stale) || !name.trim() || name.trim() === row?.name;

  function save() {
    if (blocked) return;
    const body = { name: name.trim() };
    write.mutate(row ? { typeId: row.id, body: { ...body, version } } : body, {
      onSuccess: onClose,
    });
  }

  return (
    <form
      className="flex min-w-0 flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <FormField
        id={fieldId}
        label={row ? `New name for ${row.name}` : "Type name"}
        error={fieldError}
        className="max-w-full wrap-anywhere"
      >
        <Input
          ref={focusInput}
          id={fieldId}
          className="w-56 max-w-full"
          value={name}
          disabled={busy}
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={fieldError ? `${fieldId}-error` : undefined}
          maxLength={120}
          required
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            }
          }}
          onChange={(event) => {
            if (!stale) write.reset();
            setName(event.target.value);
          }}
        />
      </FormField>
      {stale ? (
        <Callout tone="warning">
          This type changed. Review the current name and status.
          {row.version === version ? null : (
            <Button
              size="sm"
              variant="outline"
              type="button"
              onClick={() => {
                write.reset();
                setVersion(row.version);
              }}
            >
              Keep my edits
            </Button>
          )}
        </Callout>
      ) : null}
      {error && !fieldError && !stale ? (
        <Callout tone="error">{writeProblem(error, "document type")}</Callout>
      ) : null}
      <Button size="sm" type="submit" disabled={blocked}>
        {row ? "Save name" : "Create type"}
      </Button>
      <Button
        size="sm"
        type="button"
        disabled={busy}
        variant="ghost"
        onClick={onClose}
      >
        Cancel
      </Button>
    </form>
  );
}
