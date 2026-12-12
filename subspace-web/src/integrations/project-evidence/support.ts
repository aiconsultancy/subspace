import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { isApiError, isEndpointUnavailable } from "@/lib/api/errors.ts";

import { projectEvidenceKeys } from "./keys.ts";

const missingProject = "00000000-0000-0000-0000-000000000000";
const invalidRequest = "urn:subspace:problem:invalid-request";

/** The menu, overview action and page share one capability probe per session. */
export function useProjectEvidenceSupport() {
  const { api } = useServices();

  const probe = useQuery({
    queryKey: projectEvidenceKeys.support,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      try {
        await api.unwrap(
          api.client.GET("/api/v1/projects/{reference}/evidence", {
            params: { path: { reference: missingProject } },
            // Deliberately fail query decoding before the project lookup.
            querySerializer: () => "groupBy=__probe__",
            signal,
          }),
        );
      } catch (error) {
        if (isEndpointUnavailable(error)) return false;

        if (
          isApiError(error, "invalid") &&
          error.status === 400 &&
          error.problem?.type === invalidRequest
        )
          return true;
      }

      // An inconclusive reply leaves the feature available for this session.
      return null;
    },
  });

  if (probe.data === false) return "unsupported";

  return probe.data === undefined ? "checking" : "available";
}
