import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import {
  changeDecisionStatus,
  fetchIssue,
  logDecision,
  updateDecision,
} from "./api.ts";
import { decisionKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type {
  DecisionDetail,
  DecisionStatusBody,
  LogDecisionBody,
  UpdateDecisionBody,
} from "./types.ts";

/** After a write: the log, its counts and the decision's history are out of date. */
async function invalidateAround(
  queryClient: QueryClient,
  decision: DecisionDetail,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: decisionKeys.lists }),
    queryClient.invalidateQueries({ queryKey: ["decisions", "counts"] }),
    queryClient.invalidateQueries({
      queryKey: decisionKeys.revisions(decision.id),
    }),
  ]);
}

/** Stores a saved decision under both its identifier and the reference it was read by. */
function storeDecision(
  queryClient: QueryClient,
  reference: string,
  decision: DecisionDetail,
) {
  queryClient.setQueryData(decisionKeys.detail(reference), decision);
  queryClient.setQueryData(decisionKeys.detail(decision.identifier), decision);
}

/** `POST /decisions`: log a decision a person made. */
export function useLogDecision() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (body: LogDecisionBody) => logDecision(api, body),
    onSuccess: async (decision) => {
      storeDecision(queryClient, decision.identifier, decision);
      await invalidateAround(queryClient, decision);
    },
  });
}

/** `PUT /decisions/{id}/status` for the decision read by `reference`. */
export function useChangeDecisionStatus(reference: string) {
  const { api } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (body: DecisionStatusBody) =>
      changeDecisionStatus(api, reference, body),
    onSuccess: async (decision) => {
      storeDecision(queryClient, reference, decision);
      await invalidateAround(queryClient, decision);
    },
  });
}

/** `PUT /decisions/{id}` for the decision read by `reference`. */
export function useUpdateDecision(reference: string) {
  const { api } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (body: UpdateDecisionBody) =>
      updateDecision(api, reference, body),
    onSuccess: async (decision) => {
      storeDecision(queryClient, reference, decision);
      await invalidateAround(queryClient, decision);
    },
  });
}

/** Looks up an issue by its key (a read, run on demand from a form). */
export function useIssueLookup() {
  const { api } = useServices();

  return useMutation({
    mutationFn: async (key: string) => fetchIssue(api, key),
  });
}
