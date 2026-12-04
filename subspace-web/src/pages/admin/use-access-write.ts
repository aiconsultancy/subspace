import { useRef, useState } from "react";

import {
  useAfterRosterChange,
  useMemberChange,
  useRosterReset,
} from "@/integrations/admin/mutations.ts";
import {
  describeRosterChange,
  ownedAbove,
  planRoleChange,
  replacedRole,
} from "@/integrations/admin/roster.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { rosterWriteProblem } from "./roster-problem.ts";

import type { Notice } from "./StatusNotice.tsx";
import type { AdminInitiative } from "@/integrations/admin/api.ts";
import type { AncestorRoster, Roster } from "@/integrations/admin/roster.ts";
import type { MembershipRole } from "@/integrations/admin/types.ts";

export interface AccessTarget {
  readonly initiative: AdminInitiative;
  readonly roster: Roster;
  readonly ancestors: readonly AncestorRoster[];
}

/** The sentence a change on the Access page ends with. */
function sentenceFor(
  target: AccessTarget,
  userId: string,
  name: string,
  role: MembershipRole | null,
) {
  const plan = planRoleChange(target.roster, userId, role);
  const owner = ownedAbove(userId, target.ancestors);

  if (owner !== null && plan.kind === "remove")
    return `${name} is still a contributor in ${target.initiative.name}, as owner of ${owner.name}.`;

  return describeRosterChange(
    name,
    target.initiative.name,
    plan,
    replacedRole(userId, target.ancestors),
  );
}

/**
 * Role changes and removals on the Access page, against the roster version
 * shown. A failure says why and reads the roster afresh.
 */
export function useAccessWrite(selfId: string) {
  const change = useMemberChange();
  const resetRoster = useRosterReset();
  const afterChange = useAfterRosterChange(selfId);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const noticeRef = useRef<HTMLOutputElement>(null);

  async function write(
    target: AccessTarget,
    userId: string,
    name: string,
    role: MembershipRole | null,
  ) {
    const plan = planRoleChange(target.roster, userId, role);

    if (plan.kind === "none" || plan.kind === "owner") return;

    const text = sentenceFor(target, userId, name, role);

    setBusy(userId);
    setNotice(null);

    try {
      await change.mutateAsync({
        initiativeId: target.initiative.id,
        userId,
        role,
        version: target.roster.version,
      });
      setNotice({ tone: "success", text });
      afterChange(userId);
    } catch (error) {
      const apiError = toApiError(error);

      setNotice({
        tone: apiError.kind === "versionConflict" ? "warning" : "error",
        text: rosterWriteProblem(apiError),
      });
      // Read it afresh so every select shows what is saved.
      resetRoster(target.initiative.id);
    }

    setBusy(null);
  }

  return { notice, noticeRef, setNotice, busy, write, afterChange };
}
