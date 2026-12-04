import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useLiveConnection,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";

/**
 * Keeps the shell in step with the person's access: holds the live
 * connection open, refetches everything and re-runs the route guards when
 * access changes, and leaves for the waiting page when the person waits.
 */
export function useShellSync() {
  const { queryClient } = useServices();
  const identity = useIdentity();
  const router = useRouter();
  const navigate = useNavigate();

  useLiveConnection();

  useOnAccessChange(() => {
    void queryClient.invalidateQueries();
    void router.invalidate();
  });

  useEffect(() => {
    if (identity.waiting) void navigate({ to: "/awaiting-access" });
  }, [identity.waiting, navigate]);
}
