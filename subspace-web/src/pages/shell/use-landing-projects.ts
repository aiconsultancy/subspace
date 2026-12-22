import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";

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

  const enabled =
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

  if (!enabled) return { status: "mine" } as const;

  if (directory.isFetching || directory.isPending)
    return { status: "loading" } as const;

  if (directory.isError)
    return {
      status: "failed",
      error: directory.error,
      retry: directory.refetch,
    } as const;

  const active = landingProjects(directory.data);
  const saved = readLastProject();

  if (saved === allProjects || active.length === 0)
    return { status: "mine" } as const;

  const preferred = saved === null ? undefined : projectByKey(active, saved);
  const automatic = preferred ?? (active.length === 1 ? active[0] : undefined);

  if (automatic) return { status: "project", key: automatic.key } as const;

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

  return { status: "choose", projects: sortByName(active), choose } as const;
}
