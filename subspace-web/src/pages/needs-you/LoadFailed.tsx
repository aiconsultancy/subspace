import { useTransition } from "react";

import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Button } from "@/components/ui/button.tsx";

import { describeKinds } from "./needs.ts";

import type { NeedSource } from "./needs.ts";

/** Names the sources that did not load, and tries them again. */
export function LoadFailed({
  sources,
}: {
  readonly sources: readonly NeedSource[];
}) {
  const [retrying, startRetry] = useTransition();

  return (
    <div
      role="alert"
      className={`${panelFrameClass} flex flex-wrap items-center gap-3 p-4`}
    >
      <p>The {describeKinds(sources)} did not load.</p>
      <Button
        size="sm"
        variant="outline"
        disabled={retrying}
        onClick={(event) => {
          // The button is disabled now, and goes once they load.
          event.currentTarget.closest("main")?.focus();
          startRetry(async () => {
            await Promise.all(sources.map(async ({ read }) => read.refetch()));
          });
        }}
      >
        {retrying ? "Trying again…" : "Try again"}
      </Button>
    </div>
  );
}
