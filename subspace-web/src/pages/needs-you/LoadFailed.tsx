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

  // One fleet's requests can be in the list while another's are missing.
  const some = sources.filter(({ needs }) => needs.length > 0);
  const whole = sources.filter(({ needs }) => needs.length === 0);

  return (
    <div
      role="alert"
      className={`${panelFrameClass} flex flex-wrap items-center gap-3 p-4`}
    >
      <p>
        {whole.length > 0 ? `The ${describeKinds(whole)} did not load. ` : null}
        {some.length > 0 ? `Some ${describeKinds(some)} did not load.` : null}
      </p>
      <Button
        size="sm"
        variant="outline"
        disabled={retrying}
        onClick={(event) => {
          // The button is disabled now, and goes once they load.
          event.currentTarget.closest("main")?.focus();
          startRetry(async () => {
            await Promise.all(sources.map(({ read }) => read.refetch()));
          });
        }}
      >
        {retrying ? "Trying again…" : "Try again"}
      </Button>
    </div>
  );
}
