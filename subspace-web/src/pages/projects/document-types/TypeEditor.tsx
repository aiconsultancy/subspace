import { useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Input } from "@/components/ui/input.tsx";
import { useDocumentTypeChange } from "@/integrations/projects/document-types.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import type { DocumentType } from "@/integrations/projects/types.ts";

interface Draft {
  readonly kind: "name" | "active";
  readonly name: string;
  readonly version: number;
}

function focusInput(input: HTMLInputElement | null) {
  input?.focus();
}

export function TypeEditor({ row }: { readonly row?: DocumentType }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const write = useDocumentTypeChange();
  const trigger = useRef<HTMLButtonElement>(null);
  const toggle = row?.isActive ? "Retire" : "Restore";
  const busy = write.isPending;

  const stale =
    row &&
    draft &&
    (draft.version !== row.version ||
      isApiError(write.error, "versionConflict"));

  const editing = draft?.kind === "name";
  const confirming = draft?.kind === "active";

  const action = row ? "Save name" : "Create type";
  const error = write.error && toApiError(write.error);

  const fieldError = error
    ? splitFieldErrors(error, { name: "name" }).fields.name
    : undefined;

  const fieldId = `type-name-${row?.id ?? "new"}`;

  function close() {
    write.reset();
    setDraft(null);
    trigger.current?.focus();
  }

  function save() {
    if (!draft || busy || stale) return;
    const name = draft.name.trim();
    const version = draft.version;

    if (editing && (!name || name === row?.name)) return;

    const change = row
      ? {
          typeId: row.id,
          body: editing
            ? { version, name }
            : { version, isActive: !row.isActive },
        }
      : { name };

    write.mutate(change, { onSuccess: close });
  }

  return (
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      <Button
        ref={trigger}
        size="sm"
        variant={row ? "ghost" : "outline"}
        aria-label={row ? `Rename ${row.name}` : undefined}
        aria-expanded={editing}
        aria-disabled={busy || confirming}
        onClick={() => {
          if (busy || confirming) return;

          if (editing) close();
          else
            setDraft({
              kind: "name",
              name: row?.name ?? "",
              version: row?.version ?? 0,
            });
        }}
      >
        {row ? "Rename" : "Add type"}
      </Button>
      {row && !editing ? (
        <Button
          size="sm"
          variant="outline"
          aria-label={`${toggle} ${row.name}`}
          aria-expanded={confirming}
          aria-disabled={busy}
          onClick={() => {
            if (busy) return;

            if (confirming) close();
            else
              setDraft({
                kind: "active",
                name: row.name,
                version: row.version,
              });
          }}
        >
          {toggle}
        </Button>
      ) : null}
      {draft ? (
        <form
          className="flex min-w-0 flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          {editing ? (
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
                value={draft.name}
                disabled={busy}
                aria-invalid={fieldError ? true : undefined}
                aria-describedby={fieldError ? `${fieldId}-error` : undefined}
                maxLength={120}
                required
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    close();
                  }
                }}
                onChange={(event) => {
                  if (!stale) write.reset();
                  setDraft({ ...draft, name: event.target.value });
                }}
              />
            </FormField>
          ) : null}
          {stale ? (
            <Callout tone="warning">
              This type changed. Review the current name and status.
              {editing && row.version !== draft.version ? (
                <Button
                  size="sm"
                  variant="outline"
                  type="button"
                  onClick={() => {
                    write.reset();
                    setDraft({ ...draft, version: row.version });
                  }}
                >
                  Keep my edits
                </Button>
              ) : null}
            </Callout>
          ) : null}
          {error && !fieldError && !stale ? (
            <Callout tone="error">
              {writeProblem(error, "document type")}
            </Callout>
          ) : null}
          <Button
            size="sm"
            type="submit"
            disabled={
              busy ||
              Boolean(stale) ||
              (editing &&
                (!draft.name.trim() || draft.name.trim() === row?.name))
            }
          >
            {confirming ? `Confirm ${toggle.toLowerCase()}` : action}
          </Button>
          <Button
            size="sm"
            type="button"
            disabled={busy}
            variant="ghost"
            onClick={close}
          >
            Cancel
          </Button>
        </form>
      ) : null}
    </div>
  );
}
