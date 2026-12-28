import { useLayoutEffect, useRef, useState } from "react";

import {
  useAfterRosterChange,
  useMemberChange,
} from "@/integrations/admin/mutations.ts";
import {
  describeRosterChange,
  ownedAbove,
  planRoleChange,
  replacedRole,
  rosterWriteProblem,
} from "./roster.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { Notice } from "./StatusNotice.tsx";
import type {
  AdminInitiative,
  MembershipRole,
  Roster,
} from "@/integrations/admin/types.ts";
import type { AncestorRoster } from "./roster.ts";
import type { ApiError } from "@/lib/api/errors.ts";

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
 * shown. The row of a refused role says why; the page does for a removal.
 */
export function useAccessWrite(selfId: string, initiativeId?: string) {
  const change = useMemberChange();
  const afterChange = useAfterRosterChange(selfId);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const noticeRef = useRef<HTMLOutputElement>(null);
  const removing = useRef(new Set<string>());
  const openId = useRef<string | null | undefined>(null);

  // Cleared before the rows go, so that they know the person left them.
  useLayoutEffect(() => {
    openId.current = initiativeId;

    return () => {
      openId.current = null;
    };
  }, [initiativeId]);

  async function write(
    target: AccessTarget,
    userId: string,
    name: string,
    role: MembershipRole | null,
  ) {
    const text = sentenceFor(target, userId, name, role);

    let refused: ApiError | null = null;

    if (role === null) removing.current.add(userId);

    setBusy((ids) => new Set([...ids, userId]));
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
      refused = toApiError(error);
      removing.current.delete(userId);
    }

    setBusy((ids) => new Set([...ids].filter((id) => id !== userId)));

    return refused;
  }

  async function remove(target: AccessTarget, userId: string, name: string) {
    const error = await write(target, userId, name, null);

    if (error !== null)
      setNotice({
        tone: error.kind === "versionConflict" ? "warning" : "error",
        text: rosterWriteProblem(error),
      });
  }

  return {
    notice,
    noticeRef,
    setNotice,
    busy,
    write,
    remove,
    /**
     * False once the reader left the initiative or removed the person, but not
     * while the page is read again.
     */
    isOpen: (userId: string) =>
      openId.current === initiativeId && !removing.current.has(userId),
    afterChange,
  };
}
