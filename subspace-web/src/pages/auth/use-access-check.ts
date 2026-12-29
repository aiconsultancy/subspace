import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  reloadIdentity,
  useIdentity,
} from "@/integrations/identity/queries.ts";
import { useLiveConnection } from "@/integrations/live/hooks.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";

const recheckMs = 60_000;
const route = getRouteApi("/awaiting-access");

export type AccessCheckResult = "none" | "stillWaiting" | "failed";

/**
 * Checks for access: quietly every minute, on request with a busy state,
 * and at once through the live stream where the API offers an access-only
 * stream (scoped mode). Once access arrives it opens the requested page.
 */
export function useAccessCheck() {
  const { api, queryClient } = useServices();
  const identity = useIdentity();
  const navigate = useNavigate();
  const { returnUrl } = route.useSearch();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<AccessCheckResult>("none");

  useLiveConnection();

  const check = useCallback(
    async (manual: boolean) => {
      if (manual) setChecking(true);

      let next: AccessCheckResult = "none";

      try {
        const reloaded = await reloadIdentity(queryClient, api);

        if (manual && reloaded.waiting) next = "stillWaiting";
      } catch {
        next = "failed";
      }

      setResult(next);

      if (manual) setChecking(false);
    },
    [api, queryClient],
  );

  useEffect(() => {
    const timer = setInterval(() => {
      void check(false);
    }, recheckMs);

    return () => {
      clearInterval(timer);
    };
  }, [check]);

  useEffect(() => {
    if (!identity.waiting)
      void navigate({ href: safeReturnUrl(returnUrl), replace: true });
  }, [identity.waiting, navigate, returnUrl]);

  return { identity, checking, result, check };
}
