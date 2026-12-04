import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useMemberChange } from "@/integrations/admin/mutations.ts";
import { rosterQuery } from "@/integrations/admin/queries.ts";
import {
  describeRoleReplacement,
  describeRosterChange,
  describeRosterProblem,
  describeRosterReadProblem,
  planRoleChange,
} from "@/integrations/admin/roster.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { AdminInitiative } from "@/integrations/admin/api.ts";
import type { Roster } from "@/integrations/admin/roster.ts";
import type { MembershipRole } from "@/integrations/admin/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

/** Someone who can be given access. */
export interface GrantPerson {
  readonly id: string;
  readonly displayName: string;
  readonly username?: string | null;
}

/** What the drawer did, for the page's notice. */
export interface GrantResult {
  readonly initiativeId: string;
  readonly userId: string;
  readonly message: string;
  /** False when nothing needed saving. */
  readonly changed: boolean;
}

export interface GrantMessage {
  readonly tone: "error" | "warning";
  readonly text: string;
}

export type GrantField = "person" | "initiative" | null;

export interface GrantFormOptions {
  readonly people: readonly GrantPerson[];
  readonly initiatives: readonly AdminInitiative[];
  readonly fixedPerson: GrantPerson | null;
  readonly fixedInitiative: AdminInitiative | null;
  readonly roster: Roster | null;
  readonly onGranted: (result: GrantResult) => void;
  readonly onStale: (initiativeId: string) => void;
}

/** What a failed write says, and where. */
function failureOf(error: ApiError) {
  const userId = error.fieldErrors["userId"];
  const role = error.fieldErrors["role"];

  if (error.kind === "invalid" && userId !== undefined)
    return {
      message: { tone: "error", text: userId.join(" ") } as const,
      field: "person" as const,
      roleError: null,
    };

  return {
    message: {
      tone: error.kind === "versionConflict" ? "warning" : "error",
      text: describeRosterProblem(error),
    } as const,
    field: null,
    roleError:
      error.kind === "invalid" && role !== undefined ? role.join(" ") : null,
  };
}

/**
 * The Give access form: its choices, its messages and the submit. The
 * roster is read before writing (unless the page shows it), and a role the
 * person already has is replaced only after a second press.
 */
export function useGrantForm(options: GrantFormOptions) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const change = useMemberChange();
  const [personId, setPersonId] = useState(options.fixedPerson?.id ?? "");

  const [initiativeId, setInitiativeId] = useState(
    options.fixedInitiative?.id ?? "",
  );

  const [role, setRole] = useState<MembershipRole>("contributor");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [field, setField] = useState<GrantField>(null);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [message, setMessage] = useState<GrantMessage | null>(null);

  const person =
    options.fixedPerson ??
    options.people.find((item) => item.id === personId) ??
    null;

  const initiative =
    options.fixedInitiative ??
    options.initiatives.find((item) => item.id === initiativeId) ??
    null;

  function clear() {
    setConfirming(false);
    setField(null);
    setRoleError(null);
    setMessage(null);
  }

  function fail(error: ApiError, id: string) {
    const failure = failureOf(error);

    setConfirming(false);
    setMessage(failure.message);
    setField(failure.field);
    setRoleError(failure.roleError);

    if (error.kind === "versionConflict" || error.kind === "forbidden")
      options.onStale(id);
  }

  async function readRoster(target: AdminInitiative) {
    if (options.roster?.initiativeId === target.id) return options.roster;

    return queryClient.query({ ...rosterQuery(api, target.id), staleTime: 0 });
  }

  async function save(chosen: GrantPerson, target: AdminInitiative) {
    let current: Roster;

    try {
      current = await readRoster(target);
    } catch (error) {
      const apiError = toApiError(error);

      if (apiError.kind === "versionConflict")
        setMessage({
          tone: "warning",
          text: describeRosterReadProblem(apiError),
        });
      else fail(apiError, target.id);

      return;
    }

    const plan = planRoleChange(current, chosen.id, role);

    const sentence = describeRosterChange(
      chosen.displayName,
      target.name,
      plan,
    );

    if (plan.kind === "owner") {
      setMessage({ tone: "warning", text: sentence });

      return;
    }

    if (plan.kind === "set" && plan.previous !== null && !confirming) {
      setConfirming(true);
      setMessage({
        tone: "warning",
        text: describeRoleReplacement(
          chosen.displayName,
          target.name,
          plan.previous,
          plan.role,
        ),
      });

      return;
    }

    const result = {
      initiativeId: target.id,
      userId: chosen.id,
      message: sentence,
    };

    if (plan.kind !== "set") {
      options.onGranted({ ...result, changed: false });

      return;
    }

    try {
      await change.mutateAsync({
        initiativeId: target.id,
        userId: chosen.id,
        role: plan.role,
        version: current.version,
      });
    } catch (error) {
      fail(toApiError(error), target.id);

      return;
    }

    options.onGranted({ ...result, changed: true });
  }

  async function submit() {
    if (busy) return;

    if (person === null) {
      setField("person");
      setMessage({ tone: "error", text: "Choose who to give access to." });

      return;
    }

    if (initiative === null) {
      setField("initiative");
      setMessage({ tone: "error", text: "Choose an initiative." });

      return;
    }

    setBusy(true);
    setMessage(null);
    await save(person, initiative);
    setBusy(false);
  }

  return {
    personId,
    initiativeId,
    role,
    busy,
    confirming,
    field,
    roleError,
    message,
    choosePerson: (id: string) => {
      setPersonId(id);
      clear();
    },
    chooseInitiative: (id: string) => {
      setInitiativeId(id);
      clear();
    },
    chooseRole: (next: MembershipRole) => {
      setRole(next);
      clear();
    },
    submit,
  };
}

export type GrantForm = ReturnType<typeof useGrantForm>;
