import { useEffect, useRef } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Button } from "@/components/ui/button.tsx";

import { ChangedFile } from "./ChangedFile.tsx";
import { FileCounts } from "./FileCounts.tsx";
import { FileList } from "./FileList.tsx";
import { useContinuationFocus } from "./use-continuation-focus.ts";
import { useDiffSnapshot } from "./use-diff-snapshot.ts";

import type { CrewTarget } from "@/integrations/fleets/crew-queries.ts";
import type { ApiError } from "@/lib/api/errors.ts";

/** The current snapshot vanishes and releases its cache when a page rejects it. */
export function DiffSnapshot({
  target,
  onBlocked,
}: {
  readonly target: CrewTarget;
  readonly onBlocked: (error: ApiError) => void;
}) {
  const {
    read,
    current,
    error,
    blocked,
    refresh,
    select,
    nextFiles,
    nextPatch,
  } = useDiffSnapshot(target);

  const { summary, files, completeList, busy } = read;
  const list = useRef<HTMLUListElement>(null);
  const firstNewRow = useRef(0);

  const loadMore = useContinuationFocus(
    read.more,
    () => {
      if (busy) return;

      firstNewRow.current = files.length;
      nextFiles();
    },
    () => {
      list.current?.querySelectorAll("button")[firstNewRow.current]?.focus();
    },
  );

  useEffect(() => {
    if (blocked !== null) onBlocked(blocked);
  }, [blocked, onBlocked]);

  if (blocked !== null) return null;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {summary ? (
          <p className="min-w-0 wrap-anywhere text-sm text-muted-foreground">
            {read.comparison}
          </p>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={refresh}
        >
          Refresh
        </Button>
      </div>
      {summary === undefined && error !== null ? (
        <ProblemState error={error} what="crew diff" level={3} />
      ) : null}
      {read.pending && error === null ? (
        <output className="text-sm text-muted-foreground">Loading diff…</output>
      ) : null}
      {read.refreshFailed ? (
        <output className="text-sm text-muted-foreground">
          Refresh failed. Showing the last diff.
        </output>
      ) : null}
      {read.failed ? (
        <output className="text-sm text-muted-foreground">
          More changed files couldn’t be loaded. Try again.
        </output>
      ) : null}
      {summary?.total === 0 ? (
        <p className="text-muted-foreground">No changes in this comparison.</p>
      ) : null}
      {summary && summary.total > 0 ? (
        <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-semibold text-strong">
                {summary.total} changed {summary.total === 1 ? "file" : "files"}
              </h4>
              <FileCounts
                additions={summary.additions}
                deletions={summary.deletions}
              />
            </div>
            <FileList
              listRef={list}
              files={files}
              index={read.index}
              onSelect={select}
            />
            {read.more ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-disabled={busy}
                onClick={loadMore}
              >
                Load more files
              </Button>
            ) : null}
            {completeList ? null : (
              <p className="text-xs text-muted-foreground">
                Showing {files.length} of {summary.total} files.
              </p>
            )}
          </div>
          {current.file ? (
            <ChangedFile
              key={read.index}
              file={current.file}
              source={current.source}
              incomplete={current.incomplete}
              needsFiles={current.needsFiles}
              canContinue={current.more}
              failed={current.failed}
              busy={busy}
              onMore={nextPatch}
            />
          ) : null}
        </div>
      ) : null}
    </>
  );
}
