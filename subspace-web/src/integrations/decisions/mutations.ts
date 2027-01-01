import { useMutation } from "@tanstack/react-query";

import { showSaved } from "@/integrations/live/refresh.ts";
import { useServices } from "@/app/services-context.ts";

import {
  changeAnswer,
  changeDecisionStatus,
  logDecision,
  updateDecision,
} from "./api.ts";
import { decisionKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type {
  ChangeAnswerBody,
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
    queryClient.invalidateQueries({ queryKey: decisionKeys.allCounts }),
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
  for (const key of new Set([reference, decision.identifier]))
    showSaved(queryClient, decisionKeys.detail(key), decision);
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

/** Initial answers and votes use /status. A reason marks a revision via /answer. */
export function useChangeDecisionStatus(reference: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (body: DecisionStatusBody | ChangeAnswerBody) =>
      "reason" in body
        ? changeAnswer(api, reference, body)
        : changeDecisionStatus(api, reference, body),
    onSuccess: async (decision) => {
      storeDecision(queryClient, reference, decision);
      await invalidateAround(queryClient, decision);
    },
  });
}

/** `PUT /decisions/{id}` for the decision read by `reference`. */
export function useUpdateDecision(reference: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (body: UpdateDecisionBody) =>
      updateDecision(api, reference, body),
    onSuccess: async (decision) => {
      storeDecision(queryClient, reference, decision);
      await invalidateAround(queryClient, decision);
    },
  });
}
