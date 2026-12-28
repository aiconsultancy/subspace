import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { sortByName } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  projectByKey,
  projectDirectoryQuery,
} from "@/integrations/projects/directory.ts";
import {
  allProjects,
  readLastProject,
  rememberProject,
} from "@/integrations/projects/selection.ts";

import type { Project } from "@/integrations/projects/types.ts";

export const projectRoute = "/projects/$projectKey";

function landingProjects(data: readonly Project[]) {
  const active = data.filter(({ archived }) => !archived);

  // The project membership contract reports a direct grant on the project itself.
  return active.some(
    ({ access }) =>
      access?.source === "direct" &&
      access.role === "contributor" &&
      access.canEditWork,
  )
    ? active
    : [];
}

/** Resolves the signed-in root against refreshed access and the saved scope. */
export function useLandingProjects() {
  const { me, initiatives, waiting } = useIdentity();
  const { api, accessResets } = useServices();
  const router = useRouter();

  // The saved project is read once: a choice in another tab must not take this
  // page away when the projects are read again.
  const [arrival, setArrival] = useState(() => ({
    saved: readLastProject(),
    hasConfirmed: false,
  }));

  const { saved, hasConfirmed } = arrival;

  // All projects leads to Needs you, whatever the projects are.
  const enabled =
    saved !== allProjects &&
    !waiting &&
    me.kind === "human" &&
    !me.isAdmin &&
    me.initiativeAccessMode === "scoped" &&
    me.features.includes("projectMembershipRoles") &&
    initiatives.length === 0;

  const directory = useQuery({
    ...projectDirectoryQuery(api),
    enabled,
    refetchOnMount: "always",
  });

  if (waiting) return { status: "waiting" } as const;

  if (!enabled)
    return { status: me.kind === "human" ? "needsYou" : "mine" } as const;

  const unconfirmed =
    directory.isError && !directory.isFetching
      ? ({
          status: "failed",
          error: directory.error,
          retry: directory.refetch,
        } as const)
      : ({ status: "loading" } as const);

  // The shell can cache the directory. Wait for a successful read since arrival
  // even when a failed refresh has retained that cached data.
  const confirmed =
    directory.isFetchedAfterMount &&
    directory.isSuccess &&
    directory.fetchStatus === "idle";

  if (confirmed && !hasConfirmed) setArrival({ saved, hasConfirmed: true });

  if (directory.data === undefined || (!confirmed && !hasConfirmed))
    return unconfirmed;

  const active = landingProjects(directory.data);
  const preferred = saved === null ? undefined : projectByKey(active, saved);
  const automatic = preferred ?? (active.length === 1 ? active[0] : undefined);

  // Like the chooser, it stays while the projects are read again.
  if (active.length === 0) return { status: "needsYou" } as const;

  if (automatic)
    return confirmed
      ? ({ status: "project", key: automatic.key } as const)
      : unconfirmed;

  const choose = async ({ id, key }: Project) => {
    const scope = accessResets.scope();
    const sameAccess = () => scope.current;
    const { data, isSuccess } = await directory.refetch();

    if (
      !sameAccess() ||
      router.state.location.pathname !== "/" ||
      router.state.status !== "idle" ||
      !isSuccess ||
      !landingProjects(data).some((item) => item.key === key && item.id === id)
    )
      return;

    // Save after navigation so the remembered-project redirect does not run first.
    await router.navigate({
      to: projectRoute,
      params: { projectKey: key },
      replace: true,
    });

    if (sameAccess()) rememberProject(key);
  };

  return {
    status: "choose",
    projects: sortByName(active),
    checking: directory.isFetching,
    refreshFailed: directory.isRefetchError,
    choose,
  } as const;
}
