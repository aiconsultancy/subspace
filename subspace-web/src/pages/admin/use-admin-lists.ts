import { useAdminLiveRefresh } from "@/integrations/admin/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { usePeople } from "@/integrations/people/queries.ts";

import type { Identity } from "@/integrations/identity/identity.ts";

/**
 * The two lists both administration pages act on, read afresh when the
 * page opens: every initiative, and everyone with their access when the
 * API serves it. A reconnection reads them again.
 */
export function useAdminLists(identity: Identity) {
  const initiatives = useInitiatives(true);
  const people = usePeople(identity.contractSupported);

  useAdminLiveRefresh();

  return { initiatives, people };
}
