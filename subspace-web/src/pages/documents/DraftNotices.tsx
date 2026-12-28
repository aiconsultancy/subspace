import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import type { DraftState, SaveDraft } from "@/integrations/documents/types.ts";

interface DraftNoticesProps {
  readonly state: DraftState;
  /** Why the document can't be edited any more. */
  readonly ended: string | undefined;
  readonly latest: Pick<SaveDraft, "title" | "content">;
  readonly revision: number;
  readonly failed: boolean;
  readonly refreshing: boolean;
  readonly busy: boolean;
  readonly conflict: boolean;
  readonly changed: boolean;
  readonly error: Error | null;
  readonly onRetry: () => void;
  readonly onRebase: () => void;
}

export function DraftNotices({
  state,
  ended,
  latest,
  revision,
  failed,
  refreshing,
  busy,
  conflict,
  changed,
  error,
  onRetry,
  onRebase,
}: DraftNoticesProps) {
  const { draft, latestRevision } = state;

  if (ended !== undefined)
    return (
      <Callout tone="warning" title={ended}>
        Changes can no longer be saved. Copy your text before you close the
        editor.
      </Callout>
    );

  return (
    <>
      {failed || latestRevision !== revision ? (
        <Callout tone="warning">
          Check the latest revision before continuing.{" "}
          <Button variant="link" disabled={refreshing} onClick={onRetry}>
            Refresh
          </Button>
        </Callout>
      ) : null}
      {conflict ? (
        <Callout
          tone="warning"
          title={
            changed
              ? "Your draft changed in another tab."
              : "A newer revision was published."
          }
        >
          Compare your edits below before continuing. Autosave is paused.
          <details className="my-2">
            <summary className="cursor-pointer">
              Published revision {revision}
            </summary>
            <pre className="max-h-52 overflow-auto whitespace-pre-wrap">
              {latest.title}
              {"\n"}
              {latest.content}
            </pre>
          </details>
          {changed && draft ? (
            <details className="my-2">
              <summary className="cursor-pointer">Saved private draft</summary>
              <pre className="max-h-52 overflow-auto whitespace-pre-wrap">
                {draft.title}
                {"\n"}
                {draft.content}
              </pre>
            </details>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={
              busy || refreshing || failed || latestRevision !== revision
            }
            onClick={onRebase}
          >
            Keep my edits on revision {revision}
          </Button>
        </Callout>
      ) : null}
      {error && (!conflict || toApiError(error).status !== 409) ? (
        <Callout tone="error">
          {toApiError(error).problem?.detail ?? "The request failed."}
          {toApiError(error).kind === "refused"
            ? null
            : " Check your edits and try again."}
        </Callout>
      ) : null}
    </>
  );
}
