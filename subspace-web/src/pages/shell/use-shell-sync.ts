import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { awaitingAccessSearch } from "@/app/landing-state.ts";
import { applyBadge } from "@/app/live-badges.ts";
import { useServices } from "@/app/services-context.ts";
import { keepSharedReads } from "@/app/shared-reads.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useLiveConnection,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { usePullRequestRefresh } from "@/integrations/refs/pull-request-refresh.ts";

/**
 * Keeps the shell in step with the server and the person's access: holds the
 * live connection open, refreshes the reads that pages share and pull
 * requests, refetches everything and re-runs the route guards when access
 * changes, and leaves for the waiting page when the person waits.
 */
export function useShellSync() {
  const { accessResets, live, queryClient } = useServices();
  const identity = useIdentity();
  const router = useRouter();
  const navigate = useNavigate();

  useLiveConnection();
  usePullRequestRefresh();

  useEffect(
    () => keepSharedReads({ accessResets, live, queryClient }),
    [accessResets, live, queryClient],
  );

  useEffect(
    () =>
      live.subscribe((event) => {
        applyBadge(queryClient, event);
      }),
    [live, queryClient],
  );

  useEffect(
    () =>
      accessResets.register(() => {
        void queryClient.resetQueries({ queryKey: notificationKeys.all });
      }),
    [accessResets, queryClient],
  );

  useOnAccessChange(() => {
    void queryClient.invalidateQueries();
    void router.invalidate();
  });

  useEffect(() => {
    if (identity.waiting)
      void navigate({
        to: "/awaiting-access",
        search: awaitingAccessSearch(router.state.location),
        replace: true,
      });
  }, [identity.waiting, navigate, router]);
}
