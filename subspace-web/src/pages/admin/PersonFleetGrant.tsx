import { useFleetGrantChange } from "@/integrations/fleets/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { FleetGrantFields } from "./FleetGrantFields.tsx";
import { WaitingChange } from "./WaitingChange.tsx";
import {
  allMembers,
  grantLimit,
  grantLoss,
  grantSummary,
  sameGrant,
  savedGrant,
} from "./fleet-access.ts";
import { useWaitingChange } from "./use-waiting-change.ts";

import type { GrantDraft } from "./fleet-access.ts";
import type { AccessPerson } from "./PersonAccessLines.tsx";
import type { RolePanel } from "./RoleSelect.tsx";
import type { FleetAccess } from "@/integrations/fleets/types.ts";

export interface PersonFleetProps {
  readonly fleet: { readonly id: string; readonly name: string };
  readonly person: AccessPerson;
  /** The person is the reader, who cannot raise their own access. */
  readonly self: boolean;
  readonly panel: RolePanel;
}

interface PersonFleetGrantProps extends PersonFleetProps {
  readonly access: FleetAccess;
  /** The latest could not be read. The row says so. */
  readonly stale: boolean;
  readonly onReread: () => void;
}

/** One person's grant on one fleet, and the change to it that waits. */
export function PersonFleetGrant({
  fleet,
  person,
  self,
  panel,
  access,
  stale,
  onReread,
}: PersonFleetGrantProps) {
  const write = useFleetGrantChange(fleet.id);
  const subject = `${person.displayName}’s access to ${fleet.name}`;

  const saved = savedGrant(
    access.grants.find((grant) => grant.subject === person.id),
    access.version,
  );

  const none = access.grants.some((grant) => grant.subject === allMembers)
    ? "Observer from All members"
    : grantSummary(undefined);

  const nameOf = (grant: GrantDraft) =>
    grant.role === null ? none : grantSummary(grant);

  const change = useWaitingChange<GrantDraft>(
    {
      subject,
      panel,
      onSave: async (draft) => {
        try {
          await write.mutateAsync({
            subject: person.id,
            body: { ...draft, version: saved.version },
          });
          panel.onSaved(`${subject} is now “${nameOf(draft)}”.`);

          return null;
        } catch (error) {
          // So that the question starts from what is saved.
          onReread();

          return toApiError(error);
        }
      },
      explain: (error) =>
        error.kind === "versionConflict"
          ? "Someone else changed this fleet’s access while you were working. Check it and try again."
          : writeProblem(error, "fleet"),
    },
    (draft) => sameGrant(draft, saved),
  );

  const { list, draft, saving, choose } = change;

  // Someone the fleet does not list cannot be given a role on it.
  const disabled = stale || access.people.every(({ id }) => id !== person.id);

  return (
    <>
      <FleetGrantFields
        ref={list}
        roleLabel={fleet.name}
        none={none}
        value={draft ?? saved}
        maximum={grantLimit(person.id, self, saved)}
        disabled={disabled || saving}
        errors={{}}
        onChange={(update) => {
          choose({ ...(draft ?? saved), ...update });
        }}
      />
      <WaitingChange
        change={change}
        value={saved}
        nameOf={nameOf}
        loss={draft === null ? "" : grantLoss(saved, draft)}
        disabled={disabled}
        stale={false}
      />
    </>
  );
}
