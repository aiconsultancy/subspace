import { useIdentity } from "@/integrations/identity/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";
import { adminPages } from "@/pages/admin/admin-pages.ts";

/** The rail’s current identity, administration pages and pending access count. */
export function useRailAccess() {
  const identity = useIdentity();
  const { data: pending } = usePendingAccess(identity);

  return {
    identity,
    adminPages: adminPages(identity.me),
    // The last answer stays cached when someone stops being an administrator.
    pending:
      identity.me.isAdmin && pending
        ? { count: pending.people.length, more: pending.more }
        : undefined,
  };
}
