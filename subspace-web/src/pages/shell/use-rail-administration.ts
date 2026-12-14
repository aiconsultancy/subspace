import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";

import type { Identity } from "@/integrations/identity/identity.ts";

/** Administration links and the pending People badge for the current identity. */
export function useRailAdministration(identity: Identity) {
  const pending = usePendingAccess(identity);

  return {
    admin: identity.me.isAdmin,
    fleetAccess: supportsFleetAccess(identity.me),
    pending: pending.data,
  };
}
