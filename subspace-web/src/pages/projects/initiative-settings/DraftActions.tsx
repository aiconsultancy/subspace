import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { ReactNode } from "react";
import type { useInitiativeDraft } from "./use-initiative-draft.ts";

export function DraftActions({
  draft,
  label,
  latest,
  blocked = false,
  locked = false,
}: {
  readonly draft: Pick<
    ReturnType<typeof useInitiativeDraft>,
    | "values"
    | "pending"
    | "saved"
    | "conflict"
    | "error"
    | "stale"
    | "keep"
    | "discard"
  >;
  readonly label: string;
  readonly latest: ReactNode;
  readonly blocked?: boolean;
  readonly locked?: boolean;
}) {
  return (
    <>
      {draft.error ? <Callout tone="error">{draft.error}</Callout> : null}
      {draft.stale && !draft.pending && !locked ? (
        <Callout tone="warning">
          Review the latest values before keeping your edits.
          {latest}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              draft.keep();
            }}
          >
            Keep my edits
          </Button>
        </Callout>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={
            !draft.values ||
            draft.pending ||
            draft.stale ||
            draft.conflict ||
            blocked ||
            locked
          }
        >
          {label}
        </Button>
        {draft.values && !locked ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              draft.discard();
            }}
            disabled={draft.pending}
          >
            Discard edits
          </Button>
        ) : null}
        {draft.saved ? <output>Saved.</output> : null}
      </div>
    </>
  );
}
