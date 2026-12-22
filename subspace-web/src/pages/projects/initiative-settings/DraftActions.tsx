import { Button } from "@/components/ui/button.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";

import type { ReactNode } from "react";

export function DraftActions({
  draft,
  label,
  latest,
  blocked = false,
}: {
  readonly draft: {
    values: object | undefined;
    pending: boolean;
    saved: boolean;
    conflict: boolean;
    error: string | null;
    stale: boolean;
    keep: () => void;
    discard: () => void;
  };
  readonly label: string;
  readonly latest: ReactNode;
  readonly blocked?: boolean;
}) {
  return (
    <>
      {draft.error ? <Callout tone="error">{draft.error}</Callout> : null}
      {draft.stale && !draft.pending ? (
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
            blocked
          }
        >
          {label}
        </Button>
        {draft.values ? (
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
