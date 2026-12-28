import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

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
import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { describeRefusal } from "./use-waiting-change.ts";

import type { Notice, NoticeTone } from "./StatusNotice.tsx";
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
  const noticeRef = useRef<HTMLOutputElement>(null);
  const { sessionResets } = useServices();
  const session = useMemo(() => sessionResets.scope(), [sessionResets]);
  const removing = useRef(new Set<string>());
  /** The removals on their way, by initiative and person. */
  const sent = useRef(new Set<string>());
  const removed = useRef(false);
  const openId = useRef<string | null | undefined>(null);

  // Cleared before the rows go, so that they know the person left them.
  useLayoutEffect(() => {
    openId.current = initiativeId;

    return () => {
      openId.current = null;
    };
  }, [initiativeId]);

  // The button that removed someone went with their row.
  useEffect(() => {
    if (notice === null || !removed.current) return;

    removed.current = false;

    if (document.activeElement === document.body) noticeRef.current?.focus();
  }, [notice]);

  /** Adds to what was said since the last choice, so that a refusal stays. */
  function say(tone: NoticeTone, text: string) {
    setNotice((said) => ({
      tone: said === null || said.tone === "success" ? tone : said.tone,
      text: said === null ? text : `${said.text} ${text}`,
    }));
  }

  async function write(
    target: AccessTarget,
    userId: string,
    name: string,
    role: MembershipRole | null,
  ) {
    const text = sentenceFor(target, userId, name, role);

    let refused: ApiError | null = null;

    if (role === null) removing.current.add(userId);

    setNotice(null);

    try {
      await change.mutateAsync({
        initiativeId: target.initiative.id,
        userId,
        role,
        version: target.roster.version,
      });
      removed.current = role === null;
      say("success", text);
      afterChange(userId);
    } catch (error) {
      refused = toApiError(error);
      removing.current.delete(userId);
    }

    return refused;
  }

  async function remove(target: AccessTarget, userId: string, name: string) {
    const removal = `${target.initiative.id}/${userId}`;

    // The second press of a double click comes before the button is off.
    if (sent.current.has(removal)) return;

    sent.current.add(removal);

    const error = await write(target, userId, name, null);

    sent.current.delete(removal);

    if (error === null) return;

    const text = describeRefusal(
      `${name}’s role in ${target.initiative.name}`,
      error,
      rosterWriteProblem(error),
    );

    if (openId.current === initiativeId)
      say(error.kind === "versionConflict" ? "warning" : "error", text);
    // What was left does not say so, and another initiative must not.
    else if (session.current) toast.error(text);
  }

  return {
    notice,
    noticeRef,
    say,
    clearNotice: () => {
      setNotice(null);
    },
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
