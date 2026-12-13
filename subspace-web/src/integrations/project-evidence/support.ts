import { useIdentity } from "@/integrations/identity/queries.ts";

/** Whether the signed-in API advertises the project evidence route. */
export function useProjectEvidenceSupport() {
  const { me } = useIdentity();

  return me.features.includes("projectEvidence");
}
