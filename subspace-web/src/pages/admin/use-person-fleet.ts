import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useFleetGrantChange } from "@/integrations/fleets/mutations.ts";
import { fleetAccessQuery } from "@/integrations/fleets/queries.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  allMembers,
  grantSummary,
  sameGrant,
  withinGrantLimit,
} from "./fleet-access.ts";

import type { Fleet } from "@/integrations/fleets/types.ts";
import type { GrantDraft } from "./fleet-access.ts";
import type { AccessPerson } from "./PersonAccessLines.tsx";

const noGrant = {
  role: null,
  officerCode: false,
  pairing: false,
  providers: false,
} as const;

const fullGrant = {
  role: "fleetAdmin",
  officerCode: true,
  pairing: true,
  providers: true,
} as const;

export interface PersonFleetOptions {
  readonly fleet: Fleet;
  readonly person: AccessPerson;
  /** The person is the reader, who cannot raise their own access. */
  readonly self: boolean;
  readonly draft: GrantDraft | null;
  /** A change waits to be confirmed, or (null) saves or is dropped. */
  readonly onDraft: (fleetId: string, draft: GrantDraft | null) => void;
  readonly onSaved: (message: string) => void;
}

/**
 * One person's grant on one fleet. A choice saves at once, unless it gives
 * more, removes the grant or was made with a key, which may only be passing
 * through the list: then it waits to be confirmed.
 */
export function usePersonFleet(options: PersonFleetOptions) {
  const { fleet, person, self, draft, onDraft, onSaved } = options;
  const { api } = useServices();
  const read = useQuery(fleetAccessQuery(api, fleet.id));
  const change = useFleetGrantChange(fleet.id);
  const [saving, setSaving] = useState<GrantDraft | null>(null);

  const lost =
    isApiError(read.error, "forbidden") || isApiError(read.error, "notFound");

  const access = lost ? undefined : read.data;
  const grant = access?.grants.find(({ subject }) => subject === person.id);
  const { subject, ...saved } = grant ?? { subject: person.id, ...noGrant };
  const current = { ...saved, version: access?.version ?? 0 };

  const inherited =
    access?.grants.some((other) => other.subject === allMembers) === true
      ? "Observer from All members"
      : null;

  async function save(body: GrantDraft) {
    const role =
      body.role === null ? (inherited ?? "without a role") : grantSummary(body);

    setSaving(body);
    onDraft(fleet.id, null);

    try {
      await change.mutateAsync({ subject, body });
      onSaved(`${person.displayName} is now ${role} on ${fleet.name}.`);
    } catch (error) {
      // Read it again so the row shows what is saved; a conflict already has.
      if (!isApiError(error, "versionConflict")) void read.refetch();
    }

    setSaving(null);
  }

  return {
    read,
    inherited,
    managed: access?.canManage ?? !lost,
    value: saving ?? draft ?? current,
    maximum: self ? current : { ...current, ...fullGrant },
    disabled:
      saving !== null ||
      read.isError ||
      access?.people.some(({ id }) => id === person.id) !== true,
    settled: saving === null && draft === null,
    error: change.error,
    save,
    handleCancel: () => {
      onDraft(fleet.id, null);
    },
    handleChoose: (update: Partial<GrantDraft>, keyed: boolean) => {
      const next = { ...(draft ?? current), ...update };
      const gives = !withinGrantLimit(next, current);

      change.reset();

      if (sameGrant(next, current)) onDraft(fleet.id, null);
      else if (draft !== null || keyed || gives || next.role === null)
        onDraft(fleet.id, next);
      else void save(next);
    },
  };
}
