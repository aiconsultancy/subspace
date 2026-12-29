import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { modalOpen } from "@/lib/modal-open.ts";

const route = getRouteApi("/_shell/admin/people");

/**
 * Opens Give access when the address asks for it with `?grant=true`, as
 * workspace search does, once the page is `ready`. The address then drops
 * it, so that Back and a reload do not open the drawer again.
 */
export function useAskedGrant(ready: boolean, open: () => void) {
  const { grant } = route.useSearch();
  const navigate = route.useNavigate();

  const handleAsked = useEffectEvent(() => {
    // Search is open again before the page was ready: the person has gone on.
    if (!modalOpen()) open();

    void navigate({ search: ({ project }) => ({ project }), replace: true });
  });

  useEffect(() => {
    if (ready && grant === true) handleAsked();
  }, [ready, grant]);
}
