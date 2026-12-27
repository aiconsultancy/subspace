import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";

/** The rail’s current identity, admin links and pending access count. */
export function useRailAccess() {
  const identity = useIdentity();
  const { data: pending } = usePendingAccess(identity);

  return {
    identity,
    admin: identity.me.isAdmin,
    fleetAccess: supportsFleetAccess(identity.me),
    pending: pending && { count: pending.people.length, more: pending.more },
  };
}
