import { useInfiniteQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  inboxQuery,
  inboxReadDenied,
} from "@/integrations/notifications/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";
import { awaitingAccess } from "@/pages/admin/roster.ts";
import { useDismissedAccess } from "@/pages/admin/use-dismissed-access.ts";

import { accessNeed, decisionNeed, mentionNeed } from "./needs.ts";
import { useAssignedDecisions } from "./use-assigned-decisions.ts";

import type { NotificationFilters } from "@/integrations/notifications/types.ts";
import type { NeedSource } from "./needs.ts";

const mentions: NotificationFilters = { types: ["mentioned"] };

/** What waits for the person, by source, leaving out a source whose own page is closed to them. */
export function useNeedsYou() {
  const { api } = useServices();
  const identity = useIdentity();
  const decisions = useAssignedDecisions();

  const inbox = useInfiniteQuery({
    ...inboxQuery(api, mentions, true),
    // Another read would forget for a moment that the inbox is closed. An
    // access change still reads it again.
    enabled: ({ state }) => !inboxReadDenied(state.error),
  });

  const pending = usePendingAccess(identity);
  const { dismissed } = useDismissedAccess();

  const sources: NeedSource[] = [
    {
      kind: "decision",
      needs:
        decisions.data?.pages.flatMap(({ items }) =>
          items.map((item) => decisionNeed(item)),
        ) ?? [],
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
