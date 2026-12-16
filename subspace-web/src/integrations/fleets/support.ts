import type { Me } from "@/integrations/identity/types.ts";

/** Whether the signed-in person and API can open Fleet access. */
export function supportsFleetAccess(me: Me) {
  return me.kind === "human" && me.features.includes("fleetAccess");
}
