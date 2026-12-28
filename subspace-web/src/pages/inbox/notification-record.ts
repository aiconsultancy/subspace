import {
  decisionQuery,
  useDecision,
} from "@/integrations/decisions/queries.ts";
import { issueQuery, useIssue } from "@/integrations/issues/queries.ts";

import type { Services } from "@/app/services.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** The key of the decision or issue a notification is about, once it is read. */
export function useNotificationKey(item: NotificationItem, enabled = true) {
  const { decisionId, issueId } = item;
  const inDecision = decisionId !== null;
  const decision = useDecision(decisionId ?? "", enabled && inDecision);

  const issue = useIssue(
    issueId ?? "",
    enabled && !inDecision && issueId !== null,
  );

  const record = inDecision ? decision : issue;

  return record.isError ? undefined : record.data?.identifier;
}

/** Reads the decision or issue for its key, and fails when it does not open. */
export async function readNotificationKey(
  { api, queryClient }: Pick<Services, "api" | "queryClient">,
  { decisionId, issueId }: NotificationItem,
) {
  if (decisionId !== null) {
    const decision = await queryClient.query(decisionQuery(api, decisionId));

    return decision.identifier;
  }

  if (issueId === null)
    throw new Error("The notification has no linked record.");

  const issue = await queryClient.query(issueQuery(api, issueId));

  return issue.identifier;
}
