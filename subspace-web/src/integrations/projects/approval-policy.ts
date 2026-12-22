import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { projectKeys } from "./keys.ts";

export function useApprovalPolicy(reference: string, editable: boolean) {
  const { api } = useServices();
  const params = { path: { reference } };
  const key = projectKeys.project(reference);

  const reviews = useQuery({
    queryKey: [...key, "review-requirements"],
    queryFn: async () =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/review-requirements", {
          params,
        }),
      ),
  });

  const candidates = useQuery({
    queryKey: [...key, "approval-candidates"],
    queryFn: async () =>
      api.unwrap(
        api.client.GET(
          "/api/v1/projects/{reference}/human-approval-candidates",
          { params },
        ),
      ),
    enabled: editable,
  });

  return { reviews, candidates };
}
