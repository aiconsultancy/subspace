import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import { projectKeys } from "./keys.ts";

import type { CodeReview } from "./types.ts";

export function useCodeReviews(reference: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: projectKeys.codeReviews(reference),
    queryFn: async () =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/code-reviews", {
          params: { path: { reference } },
        }),
      ),
  });
}

export function useSaveCodeReviews(reference: string) {
  const { api, queryClient, sessionResets } = useServices();

  // A save moves the project to a new version, and a refusal means that what
  // shows is out of date.
  const refresh = async () =>
    queryClient.invalidateQueries({ queryKey: projectKeys.project(reference) });

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: { version: number; reviews: CodeReview[] }) =>
      api.unwrap(
        api.client.PUT("/api/v1/projects/{reference}/code-reviews", {
          params: { path: { reference } },
          body,
        }),
      ),
    onSuccess: refresh,
    onError: refresh,
  });
}
