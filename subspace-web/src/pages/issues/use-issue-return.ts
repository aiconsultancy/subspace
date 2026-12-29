import { linkOptions, useLocation, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";

import type { Services } from "@/app/services.ts";
import type { Crumb } from "@/components/patterns/Breadcrumbs.tsx";

import type { IssuesSearch } from "./issue-search.ts";

function createTrails() {
  return {
    visits: new Map<string, Crumb>(),
    projects: new Map<string, Crumb>(),
  };
}

const returns = new WeakMap<Services, ReturnType<typeof createTrails>>();

function originsFor(services: Services) {
  const existing = returns.get(services);

  if (existing) return existing;

  const origins = createTrails();
  returns.set(services, origins);
  services.accessResets.register(() => {
    origins.visits.clear();
    origins.projects.clear();
  });

  return origins;
}

/** The search has already been validated by the Issues or Trackers route. */
export function issueReturnCrumb(
  search: IssuesSearch,
  trackersOnly: boolean,
  inProject: boolean,
): Crumb {
  const { project, ...filters } = search;

  if (inProject && project)
    return {
      label: "Issues",
      ...linkOptions({
        to: "/projects/$projectKey/issues",
        params: { projectKey: project },
        search: filters,
      }),
    };

  return {
    label: trackersOnly ? "Trackers" : "Issues",
    to: trackersOnly ? "/trackers" : "/issues",
    search: { ...search },
  };
}

/** Back and Forward read the trail stored for that particular visit. */
export function useIssueReturn() {
  const services = useServices();
  const key = useLocation({ select: (location) => location.state.key });

  return useSyncExternalStore(services.accessResets.register, () =>
    key ? returns.get(services)?.visits.get(key) : undefined,
  );
}

/** The last project view is independent of the trail for this history entry. */
export function useProjectIssueReturn(projectKey: string) {
  const services = useServices();

  return useSyncExternalStore(services.accessResets.register, () =>
    returns.get(services)?.projects.get(projectKey),
  );
}

/** Only the router key lives in browser history, never a copy of the filters. */
export function useRecordIssueReturn(
  trail: Crumb | undefined,
  projectKey?: string,
) {
  const router = useRouter();
  const services = useServices();
  const scope = services.accessResets.scope();

  useEffect(() => {
    if (projectKey && trail && scope.current)
      originsFor(services).projects.set(projectKey, trail);
  }, [projectKey, trail, scope, services]);

  const record = useEffectEvent((key: string) => {
    if (trail && scope.current) originsFor(services).visits.set(key, trail);
  });

  useEffect(
    () =>
      router.history.subscribe(({ action, location }) => {
        const { key } = location.state;

        if (action.type !== "PUSH" || !key) return;
        // The history has the browser's address; the router, the app's path.
        const { pathname } = router.parseLocation(location);
        const route = router.getMatchedRoutes(pathname)[2];

        if (route?.id === "/_shell/issues/$issueKey") record(key);
      }),
    [router],
  );
}
