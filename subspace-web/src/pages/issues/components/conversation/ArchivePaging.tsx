import { Link } from "@tanstack/react-router";

import { focusComment } from "@/lib/hooks/use-comment-anchor.ts";
import { Button } from "@/components/ui/button.tsx";

import type { Paging } from "./use-archive-replies.ts";

interface ArchivePagingProps {
  readonly paging: Paging;
  readonly latest: string | undefined;
  readonly what: "replies" | "archived threads";
}

/** The API reads forward in time. Jump to the newest entry once the last batch arrives. */
export function ArchivePaging({
  paging: { more, busy, failed, extended, load },
  latest,
  what,
}: ArchivePagingProps) {
  if (!more && (!extended || !latest)) return null;
  const label = failed ? `Retry loading ${what}` : `Load more ${what}`;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {more ? (
        <>
          <Button size="sm" variant="outline" disabled={busy} onClick={load}>
            {busy ? "Loading…" : label}
          </Button>
          {failed ? (
            <span role="alert" className="text-sm text-destructive">
              Could not load more {what}.
            </span>
          ) : null}
        </>
      ) : (
        <Button size="sm" variant="outline" asChild>
          <Link
            to="."
            hash={`comment-${latest}`}
            search
            resetScroll={false}
            onClick={() => {
              if (latest) focusComment(latest);
            }}
          >
            {what === "replies" ? "Latest reply" : "Latest archived thread"}
          </Link>
        </Button>
      )}
    </div>
  );
}
