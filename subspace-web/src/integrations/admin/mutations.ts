import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { reloadIdentity } from "@/integrations/identity/queries.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";
import { writeInTurn } from "@/lib/api/write-in-turn.ts";
import { usePendingWrites } from "@/lib/hooks/use-pending-writes.ts";

import { changeMember, changeProjectMember } from "./api.ts";
import { adminKeys } from "./keys.ts";

import type { MemberChange, ProjectMemberChange } from "./api.ts";
import type { MemberWrite, Roster } from "./types.ts";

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
  const { api, queryClient, sessionResets } = useServices();

  return useMutation({
    mutationKey: adminKeys.memberChange,
    mutationFn: async (change: MemberChange) =>
      writeInTurn(
        sessionResets,
        `initiatives/${change.initiativeId}`,
        change.version,
        async (version) => changeMember(api, { ...change, version }),
      ),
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

/** Tells whether someone's role on an initiative is being saved. */
export function useMemberSaving() {
  const changes = usePendingWrites<MemberChange>(adminKeys.memberChange);

  return (initiativeId: string, userId: string) =>
    changes.some(
      (change) =>
        change?.initiativeId === initiativeId && change.userId === userId,
    );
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
  const { api, queryClient, sessionResets } = useServices();

  return useMutation({
    mutationKey: adminKeys.projectMemberChange,
    mutationFn: async (change: ProjectMemberChange) =>
      writeInTurn(
        sessionResets,
        `projects/${change.projectId}`,
        change.version,
        async (version) => changeProjectMember(api, { ...change, version }),
      ),
    onSettled: async (_result, _error, change) => {
      await queryClient.invalidateQueries({
        queryKey: adminKeys.projectRoster(change.projectId),
      });
      await queryClient.invalidateQueries({ queryKey: peopleKeys.all });
    },
  });
}

/** Whether someone's direct role on a project is being saved. */
export function useProjectMemberSaving(projectId: string, userId: string) {
  return usePendingWrites<ProjectMemberChange>(
    adminKeys.projectMemberChange,
  ).some(
    (change) => change?.projectId === projectId && change.userId === userId,
  );
}
