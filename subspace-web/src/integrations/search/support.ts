import { useIdentity } from "@/integrations/identity/queries.ts";

/** Whether the signed-in API advertises workspace search. */
export function useSearchSupport() {
  const { me } = useIdentity();

  return me.features.includes("globalSearch");
}
