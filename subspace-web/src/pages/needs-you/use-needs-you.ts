import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  inboxReadDenied,
  useInbox,
} from "@/integrations/notifications/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";
import { awaitingAccess } from "@/pages/admin/roster.ts";
import { useDismissedAccess } from "@/pages/admin/use-dismissed-access.ts";

import { accessNeed, decisionNeed, mentionNeed, requestNeed } from "./needs.ts";
import { useAssignedDecisions } from "./use-assigned-decisions.ts";
import { useFleetRequests } from "./use-fleet-requests.ts";

import type { NotificationFilters } from "@/integrations/notifications/types.ts";
import type { NeedSource } from "./needs.ts";

const mentions: NotificationFilters = { types: ["mentioned"] };

/** What waits for the person, by source, leaving out a source whose own page is closed to them. */
export function useNeedsYou() {
  const identity = useIdentity();
  const decisions = useAssignedDecisions();
  const inbox = useInbox(mentions, true);
  const { closed, requests, read } = useFleetRequests();
  const pending = usePendingAccess(identity);
  const { dismissed } = useDismissedAccess();

  const assigned = decisions.data?.pages.flatMap(({ items }) => items) ?? [];
  const assignedIds = new Set(assigned.map(({ id }) => id));
  const asked = new Map(requests.map(({ request }) => [request.id, request]));

  const sources: NeedSource[] = [
    {
      kind: "decision",
      needs: assigned.map((item) =>
        decisionNeed(item, asked.get(item.id)?.urgent ?? false),
      ),
      more: decisions.hasNextPage,
      read: decisions,
    },
  ];

  if (!inboxReadDenied(inbox.error))
    sources.push({
      kind: "mention",
      needs:
        inbox.data?.pages.flatMap(({ items }) =>
          items.map((item) => mentionNeed(item)),
        ) ?? [],
      more: inbox.hasNextPage,
      read: inbox,
    });

  if (!closed)
    sources.push({
      kind: "request",
      // A decision assigned to the person is already in the list.
      needs: requests.flatMap((item) =>
        assignedIds.has(item.request.id) ? [] : [requestNeed(item)],
      ),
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
