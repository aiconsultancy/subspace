import { useRef } from "react";

import { panelHeadingClass } from "@/components/patterns/classes.ts";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

export type OverviewQuery<T> = Pick<
  UseQueryResult<readonly T[]>,
  "data" | "isPending" | "isError" | "errorUpdatedAt" | "isFetching"
> & { readonly refetch: () => Promise<unknown> };

const headingIds = {
  milestones: "timeline-heading",
  trackers: "trackers-heading",
  decisions: "decisions-heading",
};

/** The heading stays in place when a retry replaces the button with results. */
export function OverviewRetry({
  query,
  subject,
  children,
}: {
  readonly query: OverviewQuery<unknown>;
  readonly subject: keyof typeof headingIds;
  readonly children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);

  return (
    <>
      <h3
        id={headingIds[subject]}
        ref={heading}
        tabIndex={-1}
        className={`${panelHeadingClass} mb-3 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring`}
      >
        {children}
      </h3>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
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
    </>
  );
}
