import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  inboxReadDenied,
  useInbox,
} from "@/integrations/notifications/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";
import { awaitingAccess } from "@/pages/admin/roster.ts";
import { useDismissedAccess } from "@/pages/admin/use-dismissed-access.ts";

import { accessNeed, decisionNeed, mentionNeed } from "./needs.ts";
import { useAssignedDecisions } from "./use-assigned-decisions.ts";

import type { NotificationFilters } from "@/integrations/notifications/types.ts";
import type { NeedSource } from "./needs.ts";

const mentions: NotificationFilters = { types: ["mentioned"] };

/**
 * Everything that waits for the person, by source. A source is left out
 * where its own page or menu item is closed to them.
 */
export function useNeedsYou() {
  const identity = useIdentity();
  const decisions = useAssignedDecisions();
  const inbox = useInbox(mentions, true);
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

    // As on the People page, administrators do not wait.
    const waiting = awaitingAccess(
      people.filter((person) => person.isAdminForAllSignIns !== true),
      new Set(),
      dismissed,
    );

    sources.push({
      kind: "access",
      needs: waiting.map((person) => accessNeed(person)),
      more,
      read: pending,
    });
  }

  return sources;
}
