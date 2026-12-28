import { useIdentity } from "@/integrations/identity/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";
import { awaitingAccess } from "@/pages/admin/roster.ts";
import { useDismissedAccess } from "@/pages/admin/use-dismissed-access.ts";

import { accessNeed, decisionNeed, mentionNeed, requestNeed } from "./needs.ts";
import { useAssignedDecisions } from "./use-assigned-decisions.ts";
import { useFleetRequests } from "./use-fleet-requests.ts";
import { useUnreadMentions } from "./use-unread-mentions.ts";

import type { NeedSource } from "./needs.ts";

/** What waits for the person, by source, leaving out a source whose own page is closed to them. */
export function useNeedsYou() {
  const identity = useIdentity();
  const decisions = useAssignedDecisions();
  const mentions = useUnreadMentions();
  const { closed, requests, read } = useFleetRequests(decisions.leftAt);
  const pending = usePendingAccess(identity);
  const { dismissed } = useDismissedAccess();

  const assignedIds = new Set(decisions.items.map(({ id }) => id));

  const sources: NeedSource[] = [
    {
      kind: "decision",
      needs: decisions.items.map((item) =>
        decisionNeed(item, requests.get(item.id)?.request.urgent ?? false),
      ),
      more: decisions.list.hasNextPage,
      read: decisions.list,
    },
  ];

  if (!mentions.closed)
    sources.push({
      kind: "mention",
      needs:
        mentions.list.data?.pages.flatMap(({ items }) =>
          items.map((item) => mentionNeed(item)),
        ) ?? [],
      more: mentions.list.hasNextPage,
      read: mentions.list,
    });

  if (!closed)
    sources.push({
      kind: "request",
      // A decision assigned to the person is already in the list.
      needs: Array.from(requests.values())
        .filter(({ request }) => !assignedIds.has(request.id))
        .map((asked) => requestNeed(asked)),
      more: false,
      read,
    });

  if (identity.me.isAdmin) {
    const { people = [], more = false } = pending.data ?? {};
    const admins = people.filter((person) => person.isAdminForAllSignIns);
    const adminIds = new Set(admins.map(({ id }) => id));
    const waiting = awaitingAccess(people, adminIds, dismissed);

    sources.push({
      kind: "access",
      needs: waiting.map((person) => accessNeed(person)),
      more,
      read: pending,
    });
  }

  return sources;
}
