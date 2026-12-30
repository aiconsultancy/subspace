import {
  decisionQuery,
  useDecision,
} from "@/integrations/decisions/queries.ts";
import { documentPlaceQuery } from "@/integrations/documents/queries.ts";
import { issueQuery, useIssue } from "@/integrations/issues/queries.ts";

import { notificationRecord } from "./notification-link.ts";

import type { Services } from "@/app/services.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** A project's or an initiative's document has no key. */
const documentLabel = "Document";

/** What names a notification's record: the key of the decision or issue, once it is read. */
export function useNotificationKey(item: NotificationItem, enabled = true) {
  const { kind, id } = notificationRecord(item);
  const lookup = enabled && item.recordIdentifier === undefined;
  const decision = useDecision(id, lookup && kind === "decision");
  const issue = useIssue(id, lookup && kind === "issue");

  if (kind === "document") return documentLabel;

  if (item.recordIdentifier !== undefined)
    return item.recordIdentifier ?? undefined;
  const record = kind === "decision" ? decision : issue;

  return record.isError ? undefined : record.data?.identifier;
}

/** Reads the record for what names it, and fails when it does not open. */
export async function readNotificationKey(
  { api, queryClient }: Pick<Services, "api" | "queryClient">,
  item: NotificationItem,
) {
  const { kind, id } = notificationRecord(item);

  switch (kind) {
    case "document": {
      await queryClient.query(documentPlaceQuery(api, id));

      return documentLabel;
    }

    case "decision": {
      const decision = await queryClient.query(decisionQuery(api, id));

      return decision.identifier;
    }

    case "issue": {
      const issue = await queryClient.query(issueQuery(api, id));

      return issue.identifier;
    }
  }
}
