import type { Me } from "@/integrations/identity/types.ts";
import type { Initiative } from "@/integrations/initiatives/types.ts";

/** Organisation-mode owners can manage their own initiatives, including archive and restore. */
export function canManageInitiative(
  me: Me,
  initiative: Pick<Initiative, "ownerId">,
) {
  return (
    me.kind === "human" &&
    (me.isAdmin ||
      (me.initiativeAccessMode === "organisation" &&
        me.userId === initiative.ownerId))
  );
}
