import { Button } from "@/components/ui/button.tsx";

import { RefreshNotice } from "./RefreshNotice.tsx";
import { Skeleton } from "./Skeleton.tsx";

import type { UseQueryResult } from "@tanstack/react-query";

export interface ListStatusProps {
  readonly query: Pick<
    UseQueryResult,
    "isError" | "isFetching" | "isPending" | "refetch"
  >;
  /** The list has something to show, so a failed refresh keeps it. */
  readonly loaded: boolean;
  /** What is loading, for screen readers: "Loading the documents". */
  readonly loading: string;
  /** A full sentence: "The documents did not load." */
  readonly failed: string;
}

/** A small list's loading, failed and out-of-date states, inside its panel. */
export function ListStatus({
  query,
  loaded,
  loading,
  failed,
}: ListStatusProps) {
  if (loaded) return <RefreshNotice failed={query.isError} />;

  if (query.isPending) return <Skeleton count={2} label={loading} />;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="text-[13px] text-muted-foreground">{failed}</p>
      <Button
        size="sm"
        variant="outline"
        disabled={query.isFetching}
        onClick={() => {
          void query.refetch();
        }}
      >
        Try again
      </Button>
    </div>
  );
}
