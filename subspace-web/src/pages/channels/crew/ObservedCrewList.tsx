import { useIdentity } from "@/integrations/identity/queries.ts";
import { fleetChannels } from "@/pages/channels/channels.ts";

import { CrewDiffs } from "./CrewDiffs.tsx";

import type { Fleet } from "@/integrations/fleets/types.ts";

/** Observer-only fleet entries open diff dialogs without a Channel route or IRC connection. */
export function ObservedCrewList({
  fleets,
}: {
  readonly fleets: readonly Fleet[];
}) {
  const { me } = useIdentity();

  if (fleets.length === 0) return null;

  return (
    <section
      aria-label="Crew diffs"
      className="space-y-2 border-t border-line px-2 py-3"
    >
      <h2 className="px-2 text-sm font-semibold text-strong">Crew diffs</h2>
      {fleets.map((fleet) => (
        <section key={fleet.id} aria-label={`${fleet.name} crew`}>
          <h3 className="px-2 text-xs font-medium text-muted-foreground">
            {fleet.name}
          </h3>
          <ul className="flex flex-col gap-0.5">
            {fleetChannels(fleet, false).ships.flatMap((ship) =>
              ship.captainIds === undefined
                ? []
                : [
                    <li
                      key={JSON.stringify([
                        me.userId,
                        ship.id,
                        ship.captainIds,
                      ])}
                    >
                      <CrewDiffs
                        ship={{
                          fleetId: fleet.id,
                          shipId: ship.id,
                          captainIds: ship.captainIds,
                          userId: me.userId,
                        }}
                        name={ship.name}
                        observerLabel={ship.label}
                      />
                    </li>,
                  ],
            )}
          </ul>
        </section>
      ))}
    </section>
  );
}
