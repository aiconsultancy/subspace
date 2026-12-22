import { useAdminLiveRefresh } from "@/integrations/admin/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { usePeople } from "@/integrations/people/queries.ts";

/**
 * The two lists both administration pages act on, read afresh when the
 * page opens: every initiative, and everyone with their access. A reconnection reads them again. With them, the signed-in
 * person's identity.
 */
export function useAdminLists() {
  const identity = useIdentity();
  const initiatives = useInitiatives({ fresh: true });
  const people = usePeople();

  useAdminLiveRefresh();

  return { identity, initiatives, people };
}
