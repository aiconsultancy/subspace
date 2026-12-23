import { useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { useDocumentTypeChange } from "@/integrations/projects/document-types.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { NameForm } from "./NameForm.tsx";

import type { DocumentType } from "@/integrations/projects/types.ts";

export function RowActions({ row }: { readonly row: DocumentType }) {
  const [editing, setEditing] = useState(false);
  const [version, setVersion] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const write = useDocumentTypeChange();
  const action = row.isActive ? "Retire" : "Restore";
  const confirming = version !== null;

  const stale =
    confirming &&
    (version !== row.version || isApiError(write.error, "versionConflict"));

  function closeName() {
    setEditing(false);
    trigger.current?.focus();
  }

  function cancel() {
    write.reset();
    setVersion(null);
    toggle.current?.focus();
  }

  function confirm() {
    if (version === null || stale || write.isPending) return;
    write.mutate(
      { typeId: row.id, body: { version, isActive: !row.isActive } },
      { onSuccess: cancel },
    );
  }

  return (
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      <Button
        ref={trigger}
        size="sm"
        variant="ghost"
        aria-label={`Rename ${row.name}`}
        aria-expanded={editing}
        disabled={confirming}
        onClick={() => {
          setEditing(true);
        }}
      >
        Rename
      </Button>
      {editing ? (
        <NameForm row={row} onClose={closeName} />
      ) : (
        <Button
          ref={toggle}
          size="sm"
          variant="outline"
          aria-label={`${action} ${row.name}`}
          aria-expanded={confirming}
          onClick={() => {
            if (!confirming) setVersion(row.version);
          }}
        >
          {action}
        </Button>
      )}
      {confirming ? (
        <>
          {stale ? (
            <Callout tone="warning">
              This type changed. Cancel and review its current status.
            </Callout>
          ) : null}
          {write.error && !stale ? (
            <Callout tone="error">
              {writeProblem(toApiError(write.error), "document type")}
            </Callout>
          ) : null}
          <Button
            size="sm"
            onClick={confirm}
            disabled={write.isPending || stale}
          >
            Confirm {action.toLowerCase()}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={cancel}
            disabled={write.isPending}
          >
            Cancel
          </Button>
        </>
      ) : null}
    </div>
  );
}
