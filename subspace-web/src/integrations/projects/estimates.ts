import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import { projectKeys } from "./keys.ts";
import { settingsCallbacks } from "./settings.ts";

import type { operations } from "@/lib/api/generated/schema.d.ts";
import type { Project } from "./types.ts";

type Change =
  operations["workflow.updateEstimateScale"]["requestBody"]["content"]["application/json"];

const path = "/api/v1/projects/{reference}/estimate-scale";

export function useEstimatePreview(
  project: Project,
  scale: Project["estimateScale"],
) {
  const { api } = useServices();

  return useQuery({
    queryKey: [
      ...projectKeys.project(project.key),
      "estimate-preview",
      project.version,
      scale,
    ],
    enabled: project.estimateScale !== scale,
    gcTime: 0,
    staleTime: 0,
    queryFn: async ({ signal }) =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/estimate-scale/preview", {
          params: { path: { reference: project.key }, query: { scale } },
          signal,
        }),
      ),
  });
}

export function useChangeEstimates(projectKey: string) {
  const { api, queryClient, sessionResets } = useServices();
  const { onSuccess, onError } = settingsCallbacks(queryClient, projectKey);

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: Change) =>
      api.unwrap(
        api.client.PUT(path, {
          params: { path: { reference: projectKey } },
          body,
        }),
      ),
    onSuccess: async ({ project }) => onSuccess(project),
    onError,
  });
}
