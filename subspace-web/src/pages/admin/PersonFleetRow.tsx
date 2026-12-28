import { useEffect, useRef } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { FleetGrantFields } from "./FleetGrantFields.tsx";
import { grantSummary } from "./fleet-access.ts";
import { usePersonFleet } from "./use-person-fleet.ts";

import type { PersonFleetOptions } from "./use-person-fleet.ts";

/** The person's role on one fleet, with the question a change waits for. */
export function PersonFleetRow(props: PersonFleetOptions) {
  const { fleet, person, draft } = props;
  const row = useRef<HTMLLIElement>(null);
  const used = useRef<HTMLElement>(null);
  const keyed = useRef(false);
  const grant = usePersonFleet(props);
  const { inherited, managed, read, settled } = grant;
  const error = grant.error === null ? null : toApiError(grant.error);

  // Saving disables the control that was used; an answer ends the question.
  useEffect(() => {
    if (settled && document.activeElement?.contains(row.current) === true)
      used.current?.focus();
  }, [settled]);

  // The row stays to say why a change failed, if that was the reason.
  if (!managed && error === null) return null;

  return (
    <li ref={row} className="flex flex-col gap-2 py-3 first:pt-0">
      {managed && read.data !== undefined ? (
        <fieldset
          aria-label={fleet.name}
          className="flex min-w-0 flex-col gap-2 *:max-w-none"
          onKeyDownCapture={({ target }) => {
            keyed.current = target instanceof HTMLSelectElement;
          }}
          onPointerDownCapture={() => {
            keyed.current = false;
          }}
          onChangeCapture={({ target }) => {
            if (target instanceof HTMLElement) used.current = target;
          }}
        >
          <FleetGrantFields
            roleLabel={fleet.name}
            none={inherited ?? "No access"}
            value={grant.value}
            maximum={grant.maximum}
            disabled={grant.disabled}
            errors={{}}
            onChange={(update) => {
              grant.handleChoose(update, keyed.current);
            }}
          />
          {draft === null ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <output className="basis-full">
                {draft.role === null
                  ? `Remove ${person.displayName}’s role on ${fleet.name}?${inherited === null ? "" : ` ${inherited} stays.`}`
                  : `Change ${person.displayName} to ${grantSummary(draft)} on ${fleet.name}?`}
              </output>
              <Button
                size="sm"
                disabled={grant.disabled}
                onClick={() => {
                  void grant.save(draft);
                }}
              >
                {draft.role === null ? "Remove" : "Change"}
              </Button>
              <Button size="sm" variant="ghost" onClick={grant.handleCancel}>
                Cancel
              </Button>
            </div>
          )}
        </fieldset>
      ) : (
        <span className="font-semibold">{fleet.name}</span>
      )}
      {read.isPending ? <Skeleton count={1} label="Loading fleet" /> : null}
      {managed && read.isError ? (
        <ProblemState
          error={toApiError(read.error)}
          what="fleet"
          level={3}
          onRetry={() => {
            void read.refetch();
          }}
        />
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-xs text-danger">
          {error.kind === "versionConflict"
            ? "Someone else changed this fleet’s access. The latest role is shown: check it and try again."
            : writeProblem(error, "fleet grant")}
        </p>
      )}
    </li>
  );
}
