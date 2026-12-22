import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { useWatchInboxProjects } from "@/integrations/notifications/live.ts";
import { useChangeReadState } from "@/integrations/notifications/mutations.ts";
import {
  inboxReadDenied,
  useInbox,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage, writeProblem } from "@/lib/api/messages.ts";

import { readInboxSearch } from "./filters.ts";
import { useOpenNotification } from "./use-open-notification.ts";

import type { InboxSearch } from "./filters.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

const route = getRouteApi("/_shell/inbox");

/** Bind the URL, reads and actions without keeping a second copy of the inbox. */
export function useInboxPage() {
  const search = readInboxSearch(route.useSearch());
  const setSearch = route.useNavigate();
  const navigate = useNavigate();

  useWatchInboxProjects();

  const { view, ...filters } = search;
  const unread = view !== "all";
  const list = useInbox(filters, unread);
  const counts = useUnreadCounts(filters);
  const write = useChangeReadState();
  const open = useOpenNotification();
  const denied = inboxReadDenied(list.error) || inboxReadDenied(counts.error);
  const data = denied ? undefined : list.data;
  const failure = list.error ?? (denied ? counts.error : null);

  const writeError =
    write.error && writeProblem(toApiError(write.error), "notification");

  const openError =
    open.error && problemMessage(toApiError(open.error), "linked record");

  return {
    search,
    unread,
    list,
    denied,
    data,
    count: counts.data?.total ?? 0,
    rows: data?.pages.flatMap((page) => page.items) ?? [],
    busy: write.isPending || open.isPending,
    filtered: Object.keys(filters).length > 0,
    error: failure && toApiError(failure),
    actionError: writeError ?? openError,
    changeFilters: (next: InboxSearch) => {
      write.reset();
      open.reset();
      void setSearch({
        search: {
          view: next.view,
          from: next.from,
          important: next.important,
          types: next.types?.length ? next.types.join(",") : undefined,
        },
      });
    },
    retry: () => {
      void list.refetch();
      void counts.refetch();
    },
    markMatchingRead: () => {
      open.reset();
      write.mutate({ filters });
    },
    changeReadState: (item: NotificationItem) => {
      open.reset();
      write.mutate({ id: item.id, read: !item.isRead });
    },
    openTarget: (item: NotificationItem) => {
      write.reset();
      open.mutate(item, {
        onSuccess: (target) => {
          void navigate(target);
        },
      });
    },
  };
}
