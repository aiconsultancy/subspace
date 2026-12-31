import {
  queryOptions,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { fetchPendingAccess, fetchUserBatch } from "./api.ts";
import { peopleKeys } from "./keys.ts";

import type { DocumentHome } from "@/integrations/documents/types.ts";
import type { Identity } from "@/integrations/identity/identity.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type { UserBatch } from "./api.ts";
import type { UserChoice, UserQuery } from "./types.ts";

/**
 * Who awaits access, for the Admin badge and Needs you. Only administrators
 * load it.
 */
export function pendingAccessQuery(api: ApiClient, identity: Identity) {
  return queryOptions({
    queryKey: peopleKeys.pendingAccess,
    queryFn: async () => fetchPendingAccess(api, identity.me.userId),
    enabled: identity.me.isAdmin,
  });
}

export function usePendingAccess(identity: Identity) {
  const { api } = useServices();

  return useQuery(pendingAccessQuery(api, identity));
}

/** `GET /users` for one query, up to the page cap. Each list below is one query of it. */
export function usersQuery(api: ApiClient, query: UserQuery) {
  return queryOptions({
    queryKey: peopleKeys.users(query),
    queryFn: async () => fetchUserBatch(api, query),
  });
}

function everyone({ items }: UserBatch) {
  return items;
}

/** Leave agents out of unfiltered directory responses. */
function humans({ items }: UserBatch) {
  return items.filter((person) => person.kind === "human");
}

/** Active members in the organisation directory, as seen by the current person. */
export function useActivePeople(kind: UserQuery["kind"]) {
  const { api } = useServices();

  return useQuery({
    ...usersQuery(api, kind === undefined ? {} : { kind }),
    select: everyone,
    // Recheck eligibility when the settings mount or the window regains focus.
    staleTime: 0,
  });
}

/** People and agents who can be assigned issues in a project. */
export function useAssignable(projectKey: string | null, enabled = true) {
  const { api } = useServices();

  return useQuery({
    ...usersQuery(api, { project: projectKey ?? "" }),
    select: everyone,
    enabled: enabled && projectKey !== null,
    staleTime: 5 * 60_000,
  });
}

/**
 * The people a comment can mention: those of its project, or with null, for
 * a text in no project, everyone the person can see.
 */
export function useMentionable(project: string | null, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    ...usersQuery(api, project === null ? {} : { project }),
    select: everyone,
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** The people who may be assigned a proposal in a project, while `enabled`. */
export function useDecisionAssignees(projectKey: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    ...usersQuery(api, {
      project: projectKey.toUpperCase(),
      decisionAssignees: "true",
    }),
    select: humans,
    enabled,
  });
}

/** Decisions and reviews require the same active human project contributors.
 * An initiative needs its own scope, even when it contains projects. */
export function useDocumentReviewers(
  home: NonNullable<DocumentHome>,
  enabled: boolean,
) {
  const { api } = useServices();

  const scope: UserQuery =
    home.kind === "project"
      ? { project: home.id, decisionAssignees: "true" }
      : { reviewInitiative: home.id };

  return useQuery({
    ...usersQuery(api, scope),
    select: humans,
    enabled,
    staleTime: 0,
  });
}

/** People who may be named as a decision's maker, while `enabled`. */
export function useDecisionMakers(enabled: boolean) {
  const { api } = useServices();

  return useQuery({ ...usersQuery(api, {}), select: humans, enabled });
}

/** One list for each project, as its assignee menus read it. */
const oneByOne = (keys: readonly string[]): readonly UserQuery[] =>
  keys.map((project) => ({ project }));

/** The most projects the API takes in one people request. */
const maxProjectKeys = 100;

/**
 * The lists that together hold the people of the projects. One project uses
 * the list that its assignee menus read. An API without `peopleByProjects`
 * would ignore `projectKeys`, so it is asked project by project.
 */
export function projectScopes(
  keys: readonly string[],
  { features }: Pick<Identity["me"], "features">,
): readonly UserQuery[] {
  if (keys.length < 2 || !features.includes("peopleByProjects"))
    return oneByOne(keys);

  // In one order, so the same projects are always the same query.
  const sorted = keys.toSorted();

  return Array.from(
    { length: Math.ceil(sorted.length / maxProjectKeys) },
    (_, index) => ({
      projectKeys: sorted.slice(
        index * maxProjectKeys,
        (index + 1) * maxProjectKeys,
      ),
    }),
  );
}

/**
 * The people and agents who reach any of `projectKeys`, each once,
 * while `enabled`. With scoped access the organisation-wide list leaves
 * out people whose only access is to a project, so it names the projects;
 * with organisation-wide access the API lists everyone whatever the
 * project, so it names none. Other projects are another list: until it
 * answers, the people of the last one stay, unless access changes.
 */
function useProjectDirectory(
  projectKeys: readonly string[],
  enabled: boolean,
  kind?: UserChoice["kind"],
) {
  const { accessResets, api } = useServices();
  const { me } = useIdentity();
  const [kept, setKept] = useState<readonly UserChoice[]>([]);

  useEffect(
    () =>
      accessResets.register(() => {
        setKept([]);
      }),
    [accessResets],
  );

  const scopes: readonly UserQuery[] =
    me.initiativeAccessMode === "scoped"
      ? projectScopes(projectKeys, me)
      : [{}];

  const lists = (queries: readonly UserQuery[]) =>
    queries.map((query) => ({
      ...usersQuery(api, query),
      enabled,
      staleTime: 5 * 60_000,
    }));

  const first = useQueries({ queries: lists(scopes) });

  // The page cap is for each list. Where it cut off a list of several
  // projects, each project's own list adds the people beyond it.
  const cutOff = scopes.flatMap((scope, index) =>
    first[index]?.data?.nextCursor ? oneByOne(scope.projectKeys ?? []) : [],
  );

  const { reading, ...directory } = useQueries({
    queries: lists(cutOff),
    combine: (rest) => {
      const results = [...first, ...rest];

      const waiting =
        enabled &&
        results.some(({ isPending, isFetched }) => isPending && !isFetched);

      const people = new Map<string, UserChoice>(
        waiting ? kept.map((person) => [person.id, person]) : [],
      );

      for (const person of results.flatMap(({ data }) => data?.items ?? []))
        if (kind === undefined || person.kind === kind)
          people.set(person.id, person);

      // Retrying a failed initial read sets it back to pending. Keep the
      // warning and its focused retry button until the lookup succeeds.
      const failed = results.filter(
        (result) => result.isError || (result.isPending && result.isFetched),
      );

      return {
        users: [...people.values()],
        reading: results.some(({ isFetching }) => isFetching),
        hasError: failed.length > 0,
        retrying: failed.some((result) => result.isFetching),
        retryFailed: () => {
          for (const result of failed)
            void result.refetch({ cancelRefetch: false });
        },
      };
    },
  });

  // An access change reads every list again, so people read before it are not kept.
  if (!reading && kept !== directory.users) setKept(directory.users);

  return directory;
}

/** People and agents available to the issue filters. */
export function useProjectUsers(
  projectKeys: readonly string[],
  enabled: boolean,
) {
  return useProjectDirectory(projectKeys, enabled).users;
}

/** People who reach the projects, for workflows assigned only to humans. */
export function useProjectPeople(
  projectKeys: readonly string[],
  enabled: boolean,
) {
  return useProjectDirectory(projectKeys, enabled, "human");
}

/**
 * Everyone who has signed in, for the administration pages, read afresh
 * whenever a page opens, with each person's memberships and owned
 * initiatives. Agents are left out.
 */
export function usePeople() {
  const { api } = useServices();

  return useInfiniteQuery({
    queryKey: peopleKeys.access,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) =>
      fetchUserBatch(api, { view: "initiativeAccess" }, pageParam ?? undefined),
    getNextPageParam: (page) => page.nextCursor,
    select: ({ pages }) => {
      const people = new Map<string, UserChoice>();

      for (const page of pages)
        for (const person of humans(page)) people.set(person.id, person);

      return [...people.values()];
    },
    staleTime: 0,
  });
}
