import { toast } from "sonner";

import { useDecision } from "@/integrations/decisions/queries.ts";
import { useIssue } from "@/integrations/issues/queries.ts";
import { useChangeReadState } from "@/integrations/notifications/mutations.ts";

import { NeedRow } from "./NeedRow.tsx";
import { mentionNeed } from "./needs.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

/** A mention, with its record's key. As in the Inbox, opening the comment marks it as read. */
export function MentionRow({ item }: { readonly item: NotificationItem }) {
  const { id, decisionId, issueId } = item;
  const inDecision = decisionId !== null;
  const decision = useDecision(decisionId ?? "", inDecision);
  const issue = useIssue(issueId ?? "", !inDecision && issueId !== null);
  const { mutateAsync } = useChangeReadState();

  async function markRead() {
    try {
      await mutateAsync({ id, read: true });
    } catch {
      toast.error("Could not mark the notification as read.");
    }
  }

  return (
    <NeedRow
      need={mentionNeed(item, (inDecision ? decision : issue).data?.identifier)}
      onOpen={() => {
        // The read-only demo would refuse it. A document's mention is read in the Inbox.
        if (!import.meta.env.DEMO && (decisionId ?? issueId)) void markRead();
      }}
    />
  );
}
