import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { isApiError, isEndpointUnavailable } from "@/lib/api/errors.ts";

import { fetchProjectEvidence } from "./api.ts";
import { projectEvidenceKeys } from "./keys.ts";

/** The project-read policy returns this problem for missing or unreadable projects. */
export function projectEvidenceUnavailable(error: unknown) {
  return isEndpointUnavailable(error, "Project not found.");
}

// With an empty directory, a project-level 404 still confirms the route exists.
const missingProject = "00000000-0000-0000-0000-000000000000";

/** The menu, overview action and page share one capability probe per session. */
export function useProjectEvidenceSupport() {
  const { api } = useServices();
  const directory = useProjectDirectory();
  const project = directory.data?.find(({ archived }) => !archived);

  const probe = useQuery({
    queryKey: projectEvidenceKeys.support,
    enabled: directory.data !== undefined,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      try {
        await fetchProjectEvidence(
          api,
          project?.key ?? missingProject,
          {},
          1,
          undefined,
          signal,
        );

        return true;
      } catch (error) {
        if (projectEvidenceUnavailable(error)) return false;

        if (isApiError(error, "notFound")) return true;

        throw error;
      }
    },
  });

  if (probe.data === false) return "unsupported";

  if (probe.data === true || probe.isError || directory.isError)
    return "available";

  return "checking";
}
