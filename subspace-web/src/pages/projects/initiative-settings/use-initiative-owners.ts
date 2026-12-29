import { useIdentity } from "@/integrations/identity/queries.ts";
import { useActivePeople } from "@/integrations/people/queries.ts";

/** New and transferred owners must be human in scoped access mode. */
export function useInitiativeOwners() {
  const { me } = useIdentity();

  return useActivePeople(
    me.initiativeAccessMode === "scoped" ? "human" : undefined,
  );
}
