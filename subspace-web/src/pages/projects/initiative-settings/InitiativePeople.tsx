import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";

import { InitiativeOwner } from "./InitiativeOwner.tsx";
import { InitiativeStakeholders } from "./InitiativeStakeholders.tsx";
import { useInitiativeOwners } from "./use-initiative-owners.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

export function InitiativePeople({
  initiative,
}: {
  readonly initiative: InitiativeDetail;
}) {
  const directory = useInitiativeOwners();
  const people = directory.data ?? [];

  const directoryReady = directory.data !== undefined && !directory.isError;

  return (
    <Panel title="People" headingLevel={2}>
      {directory.isError ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm">
            The organisation directory could not be loaded.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={directory.isFetching}
            onClick={() => {
              void directory.refetch();
            }}
          >
            Retry directory
          </Button>
        </div>
      ) : null}
      <InitiativeOwner
        initiative={initiative}
        people={people}
        directoryReady={directoryReady}
      />
      <InitiativeStakeholders
        initiative={initiative}
        people={people.filter(({ kind }) => kind === "human")}
        directoryReady={directoryReady}
      />
    </Panel>
  );
}
