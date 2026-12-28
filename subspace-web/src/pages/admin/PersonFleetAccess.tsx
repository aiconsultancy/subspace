import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { fleetDirectoryQuery } from "@/integrations/fleets/queries.ts";
import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";

import { PersonFleetRow } from "./PersonFleetRow.tsx";

import type { PersonFleetOptions } from "./use-person-fleet.ts";

/** The changes that wait to be confirmed, by fleet. */
export type FleetDrafts = Readonly<Record<string, PersonFleetOptions["draft"]>>;

interface PersonFleetAccessProps extends Omit<
  PersonFleetOptions,
  "draft" | "fleet" | "self"
> {
  readonly drafts: FleetDrafts;
}

/** One person's role on each fleet the reader manages, each read on its own. */
export function PersonFleetAccess({
  person,
  drafts,
  onDraft,
  onSaved,
}: PersonFleetAccessProps) {
  const { api } = useServices();
  const { me } = useIdentity();
  const enabled = supportsFleetAccess(me);
  const read = useQuery({ ...fleetDirectoryQuery(api), enabled });
  const { data: fleets, error } = read;

  if (!enabled || fleets?.length === 0 || isApiError(error, "notFound"))
    return null;

  return (
    <section
      aria-label="Fleet access"
      className="flex flex-col gap-3 border-t border-line pt-4"
    >
      <h3 className="font-semibold">Fleet access</h3>
      {fleets === undefined && error !== null ? (
        <ProblemState
          error={toApiError(error)}
          what="list of fleets"
          level={3}
          onRetry={() => {
            void read.refetch();
          }}
        />
      ) : null}
      {read.isPending ? <Skeleton count={1} label="Loading fleets" /> : null}
      <ul aria-label="Fleets" className="divide-y divide-line">
        {fleets?.map((fleet) => (
          <PersonFleetRow
            key={fleet.id}
            fleet={fleet}
            person={person}
            self={me.userId === person.id}
            draft={drafts[fleet.id] ?? null}
            onDraft={onDraft}
            onSaved={onSaved}
          />
        ))}
      </ul>
    </section>
  );
}
