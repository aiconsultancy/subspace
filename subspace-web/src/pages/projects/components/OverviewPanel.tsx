import { useRef } from "react";

import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

export type OverviewQuery<T> = Pick<
  UseQueryResult<readonly T[]>,
  "data" | "isPending" | "isError" | "errorUpdatedAt" | "isFetching"
> & { readonly refetch: () => Promise<unknown> };

/**
 * A panel of the project overview, for one read. A failed read says so with a
 * Retry; focus then moves to the heading, which stays when the button goes.
 */
export function OverviewPanel({
  title,
  count,
  query,
  subject,
  children,
}: {
  readonly title: string;
  readonly count?: ReactNode;
  readonly query: OverviewQuery<unknown>;
  /** What the read brings, in the plural: "milestones". */
  readonly subject: string;
  readonly children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);

  return (
    <Panel title={title} count={count} headingRef={heading} className="mb-4">
      <div
        hidden={!query.isError}
        className="flex flex-wrap items-center gap-x-3 gap-y-2"
      >
        <RefreshNotice failed={query.isError && query.data !== undefined} />
        <output className="text-[13px] text-muted-foreground empty:hidden">
          {query.isError && query.data === undefined
            ? `The ${subject} did not load.`
            : null}
        </output>
        {query.isError ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={query.isFetching}
            onClick={() => {
              heading.current?.focus();
              void query.refetch();
            }}
          >
            Retry {subject}
          </Button>
        ) : null}
      </div>
      <div className="empty:hidden">{children}</div>
    </Panel>
  );
}
