import { useDecisionKeys } from "@/integrations/refs/queries.ts";
import {
  describeActivity,
  loggedDecisionIds,
} from "@/pages/issues/activity.ts";

import type { useActivity } from "@/integrations/issues/queries.ts";
import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";

/** An issue's activity in words, with the keys of the decisions it logged; undefined while it loads. */
export function useActivityLines(
  issue: IssueDetail,
  states: readonly WorkflowState[] | undefined,
  activity: ReturnType<typeof useActivity>["data"],
) {
  const entries = activity?.items ?? [];
  const decisionKeys = useDecisionKeys(loggedDecisionIds(entries));

  return activity === undefined
    ? undefined
    : describeActivity(entries, {
        issueType: issue.type,
        states,
        decisionKeys,
      });
}
