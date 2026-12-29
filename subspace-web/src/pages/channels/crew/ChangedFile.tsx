import { useRef } from "react";

import { CodeBlock } from "@/components/content/index.ts";
import { Button } from "@/components/ui/button.tsx";

import { useContinuationFocus } from "./use-continuation-focus.ts";

import type { CrewDiffFile } from "@/integrations/fleets/types.ts";

export function ChangedFile({
  file,
  source,
  incomplete,
  needsFiles,
  canContinue,
  failed,
  busy,
  onMore,
}: {
  readonly file: CrewDiffFile;
  readonly source: string;
  readonly incomplete: boolean;
  readonly needsFiles: boolean;
  readonly canContinue: boolean;
  readonly failed: boolean;
  readonly busy: boolean;
  readonly onMore: () => void;
}) {
  const preview = useRef<HTMLDivElement>(null);

  const loadMore = useContinuationFocus(
    canContinue,
    () => {
      if (!busy) onMore();
    },
    () => {
      preview.current?.querySelector("pre")?.focus();
    },
  );

  return (
    <section className="min-w-0 space-y-2" aria-label="Selected change">
      <h4 className="font-mono text-sm font-semibold wrap-anywhere text-strong">
        {file.path}
      </h4>
      <p className="text-xs wrap-anywhere text-muted-foreground">
        <span className="capitalize">{file.status}</span>
        {file.untracked ? " · Untracked" : ""}
        {file.kind ? ` · ${file.kind}` : ""}
        {file.previousPath === null ? "" : ` · From ${file.previousPath}`}
      </p>
      {file.binary ? (
        <p className="text-sm text-muted-foreground">
          Binary file
          {typeof file.size === "number"
            ? ` · ${file.size.toLocaleString("en-GB")} bytes`
            : ""}
          . No text patch.
        </p>
      ) : (
        <>
          {source ? (
            <div ref={preview}>
              <CodeBlock source={source} language="diff" />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No text patch available.
            </p>
          )}
          {incomplete ? (
            <p className="text-xs text-muted-foreground">
              {canContinue
                ? "Showing part of this patch."
                : "This patch preview is incomplete."}
              {needsFiles ? " Load the remaining files to continue it." : null}
            </p>
          ) : null}
          {failed ? (
            <output className="block text-xs text-muted-foreground">
              The next part of the patch couldn’t be loaded.
            </output>
          ) : null}
          {canContinue ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-disabled={busy}
              onClick={loadMore}
            >
              Load more patch
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
