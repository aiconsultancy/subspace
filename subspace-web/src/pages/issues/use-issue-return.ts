import { useLocation, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";

import type { Services } from "@/app/services.ts";
import type { Crumb } from "@/components/patterns/Breadcrumbs.tsx";

import type { IssuesSearch } from "./issue-search.ts";

const returns = new WeakMap<Services, Map<string, Crumb>>();

function originsFor(services: Services) {
  const existing = returns.get(services);

  if (existing) return existing;

  const origins = new Map<string, Crumb>();
  returns.set(services, origins);
  services.accessResets.register(() => {
    origins.clear();
  });

  return origins;
}

/** The search has already been validated by the Issues or Trackers route. */
export function issueReturnCrumb(
  search: IssuesSearch,
  trackersOnly: boolean,
): Crumb {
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
    key ? returns.get(services)?.get(key) : undefined,
  );
}

/** Only the router key lives in browser history, never a copy of the filters. */
export function useRecordIssueReturn(trail: Crumb | undefined) {
  const router = useRouter();
  const services = useServices();
  const scope = services.accessResets.scope();

  const record = useEffectEvent((key: string) => {
    if (trail && scope.current) originsFor(services).set(key, trail);
  });

  useEffect(
    () =>
      router.history.subscribe(({ action, location }) => {
        const { key } = location.state;

        if (action.type !== "PUSH" || !key) return;
        const route = router.getMatchedRoutes(location.pathname)[2];

        if (route?.id === "/_shell/issues/$issueKey") record(key);
      }),
    [router],
  );
}
