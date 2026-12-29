import { useLayoutEffect, useRef, useState } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { checkoutChanged } from "@/integrations/fleets/crew-queries.ts";

import { DiffSnapshot } from "./DiffSnapshot.tsx";

import type { CrewTarget } from "@/integrations/fleets/crew-queries.ts";
import type { CrewDiffMode } from "@/integrations/fleets/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

const modes: readonly {
  readonly value: CrewDiffMode;
  readonly name: string;
}[] = [
  { value: "branch", name: "Branch" },
  { value: "committed", name: "Committed" },
  { value: "working", name: "Working" },
];

/** A read-only view of the selected crew checkout. */
export function CrewDiffViewer({
  ship,
  checkout,
  onBack,
}: Omit<CrewTarget, "mode"> & { readonly onBack?: (() => void) | undefined }) {
  const [mode, setMode] = useState<CrewDiffMode>("branch");
  const [blocked, setBlocked] = useState<ApiError | null>(null);
  const title = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    title.current?.focus();
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          ref={title}
          tabIndex={-1}
          className="min-w-0 wrap-anywhere text-heading font-semibold text-strong"
        >
          {checkout.name}{" "}
          <span className="text-sm font-normal text-muted-foreground">
            {checkout.project ?? "Default checkout"}
          </span>
        </h3>
        {onBack ? (
          <Button type="button" size="sm" variant="outline" onClick={onBack}>
            All checkouts
          </Button>
        ) : null}
      </div>
      <fieldset aria-label="Comparison mode" className="flex flex-wrap gap-2">
        {modes.map(({ value, name }) => (
          <Button
            key={value}
            type="button"
            size="sm"
            variant={mode === value ? "secondary" : "outline"}
            aria-pressed={mode === value}
            aria-disabled={blocked !== null}
            onClick={() => {
              if (blocked === null) setMode(value);
            }}
          >
            {name}
          </Button>
        ))}
      </fieldset>
      {blocked === null ? (
        <DiffSnapshot
          key={JSON.stringify([mode, checkout.branch, checkout.head])}
          target={{ ship, checkout, mode }}
          onBlocked={(error) => {
            if (document.activeElement === document.body)
              title.current?.focus();

            setBlocked(error);
          }}
        />
      ) : (
        <div className="space-y-3">
          {checkoutChanged(blocked) ? (
            <p role="alert" className="text-sm text-muted-foreground">
              This checkout changed. Refresh to read the current diff.
            </p>
          ) : (
            <ProblemState error={blocked} what="crew diff" level={3} />
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              title.current?.focus();
              setBlocked(null);
            }}
          >
            Refresh
          </Button>
        </div>
      )}
    </div>
  );
}
