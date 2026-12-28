import { useShownFleets } from "@/integrations/fleets/shown-fleets.ts";
import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { PersonFleetRead } from "./PersonFleetRead.tsx";
import { PersonFleetRow } from "./PersonFleetRow.tsx";

import type { PersonFleetProps } from "./PersonFleetGrant.tsx";

/** One person's role on each fleet the reader manages, each read on its own. */
export function PersonFleetAccess({
  person,
  panel,
}: Pick<PersonFleetProps, "person" | "panel">) {
  const { me } = useIdentity();
  const enabled = supportsFleetAccess(me);
  const read = useShownFleets([], enabled);
  const { data: fleets, error } = read;

  if (!enabled || fleets?.length === 0 || isApiError(error, "notFound"))
    return null;

  return (
    <section
      aria-label="Fleet access"
      className="flex flex-col gap-3 border-t border-line pt-4"
    >
      <h3 className="font-semibold">Fleet access</h3>
      <ul aria-label="Fleets" className="divide-y divide-line">
        {fleets?.map((fleet) => (
          <PersonFleetRow
            key={fleet.id}
            fleet={fleet}
            person={person}
            self={me.userId === person.id}
            panel={panel}
          />
        ))}
      </ul>
      <PersonFleetRead read={read} what="list of fleets" />
    </section>
  );
}
