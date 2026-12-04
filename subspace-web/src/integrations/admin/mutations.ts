import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { reloadIdentity } from "@/integrations/identity/queries.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";

import { changeMember } from "./api.ts";
import { adminKeys } from "./keys.ts";

import type { MemberChange } from "./api.ts";
import type { Roster } from "./roster.ts";
import type { MemberWrite } from "./types.ts";

/** The roster after a write: the new version, and the member set or gone. */
export function rosterAfter(
  roster: Roster,
  userId: string,
  result: MemberWrite,
): Roster {
  const others = roster.members.filter((member) => member.userId !== userId);

  return {
    ...roster,
    version: result.version,
    members: result.member === null ? others : [...others, result.member],
  };
}

/**
 * Sets or removes a membership, then puts the answer into the cached
 * roster so the next write uses its new version. Never retried: a 409 is
 * for the person to look at.
 */
export function useMemberChange() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (change: MemberChange) => changeMember(api, change),
    onSuccess: (result, change) => {
      queryClient.setQueryData<Roster>(
        adminKeys.roster(change.initiativeId),
        (roster) =>
          roster === undefined
            ? roster
            : rosterAfter(roster, change.userId, result),
      );
    },
  });
}

/**
 * What a roster change makes stale: the people (and the rail's awaiting
 * access badge) and, when the change was to yourself, your identity.
 */
export function useAfterRosterChange(selfId: string) {
  const { api, queryClient } = useServices();

  return useCallback(
    (userId: string) => {
      void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
      void queryClient.invalidateQueries({ queryKey: adminKeys.people });

      if (userId === selfId) void reloadIdentity(queryClient, api);
    },
    [api, queryClient, selfId],
  );
}

/** Reads a roster again from scratch: its rows go back to loading. */
export function useRosterReset() {
  const { queryClient } = useServices();

  return useCallback(
    (initiativeId: string) => {
      void queryClient.resetQueries({
        queryKey: adminKeys.roster(initiativeId),
      });
    },
    [queryClient],
  );
}

/** Reads a roster again, keeping its rows on screen until the new read. */
export function useRosterRefresh() {
  const { queryClient } = useServices();

  return useCallback(
    (initiativeId: string) => {
      void queryClient.invalidateQueries({
        queryKey: adminKeys.roster(initiativeId),
      });
    },
    [queryClient],
  );
}
