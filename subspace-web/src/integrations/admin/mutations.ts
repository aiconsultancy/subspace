import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { reloadIdentity } from "@/integrations/identity/queries.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";

import { changeMember, changeProjectMember } from "./api.ts";
import { adminKeys } from "./keys.ts";

import type { MemberChange, ProjectMemberChange } from "./api.ts";
import type { MemberWrite, Roster } from "./types.ts";
import type { QueryClient } from "@tanstack/react-query";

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

/** The version that our own writes, and nobody else's, have made of `version`. */
function ownVersion(
  queryClient: QueryClient,
  initiativeId: string,
  version: number,
): number {
  const next = queryClient.getQueryData<number>(
    adminKeys.rosterVersionAfter(initiativeId, version),
  );

  return next === undefined || next <= version
    ? version
    : ownVersion(queryClient, initiativeId, next);
}

/**
 * Sets or removes a membership, then puts the answer into the cached
 * roster so the next write uses its new version. Writes are sent one after
 * the other: one confirmed before the last was answered builds on it. Never
 * retried: a 409 is for the person to look at.
 */
export function useMemberChange() {
  const { api, queryClient } = useServices();

  return useMutation({
    scope: { id: "roster" },
    mutationFn: async (change: MemberChange) => {
      const { initiativeId } = change;
      const version = ownVersion(queryClient, initiativeId, change.version);
      const result = await changeMember(api, { ...change, version });

      queryClient.setQueryData(
        adminKeys.rosterVersionAfter(initiativeId, version),
        result.version,
      );

      return result;
    },
    onSuccess: (result, change) => {
      queryClient.setQueryData<Roster>(
        adminKeys.roster(change.initiativeId),
        (roster) =>
          roster === undefined
            ? roster
            : rosterAfter(roster, change.userId, result),
      );
    },
    // Someone else was first, or it was saved and only the answer was lost.
    onError: (_error, { initiativeId }) => {
      void queryClient.invalidateQueries({
        queryKey: adminKeys.roster(initiativeId),
      });
      void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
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

export function useProjectMemberChange() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (change: ProjectMemberChange) =>
      changeProjectMember(api, change),
    onSettled: async (_result, _error, change) => {
      await queryClient.invalidateQueries({
        queryKey: adminKeys.projectRoster(change.projectId),
      });
      await queryClient.invalidateQueries({ queryKey: peopleKeys.all });
    },
  });
}
