import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** Resolve the record ID to its current public identifier with its normal scoped read. */
export function useOpenNotification() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (item: NotificationItem) => {
      const hash = item.commentId === null ? "" : `comment-${item.commentId}`;

      if (item.decisionId !== null) {
        const decision = await queryClient.query(
          decisionQuery(api, item.decisionId),
        );

        return {
          to: "/decisions/$decisionId",
          params: { decisionId: decision.identifier },
          hash,
        } as const;
      }

      if (item.issueId !== null) {
        const issue = await queryClient.query(issueQuery(api, item.issueId));

        return {
          to: "/issues/$issueKey",
          params: { issueKey: issue.identifier },
          hash,
        } as const;
      }

      throw new Error("The notification has no linked record.");
    },
  });
}
