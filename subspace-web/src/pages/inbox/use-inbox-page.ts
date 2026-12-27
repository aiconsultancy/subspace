import { toast } from "sonner";

import { useWatchAllProjects } from "@/integrations/live/activity.ts";
import { useChangeReadState } from "@/integrations/notifications/mutations.ts";
import {
  inboxReadDenied,
  useInbox,
  useUnreadCounts,
} from "@/integrations/notifications/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage, writeProblem } from "@/lib/api/messages.ts";

import { unreadCount } from "./filters.ts";
import { useInboxContext } from "./use-inbox-context.ts";
import { useInboxSelection } from "./use-inbox-selection.ts";
import { useOpenNotification } from "./use-open-notification.ts";

/** Bind the URL, reads and actions without keeping a second copy of the inbox. */
export function useInboxPage() {
  const { search, people, navigate, changeFilters, scope, session } =
    useInboxContext();

  useWatchAllProjects();

  const { view, ...filters } = search;
  const unread = view !== "all";
  const list = useInbox(filters, unread);
  // Equal query keys share the request. Keep the current server total separate
  // from the breakdowns so only the server defines which entries are important.
  const { important: onlyImportant, ...otherFilters } = filters;
  const counts = useUnreadCounts(onlyImportant ? filters : otherFilters);
  const breakdown = useUnreadCounts(onlyImportant ? { important: true } : {});
  const important = useUnreadCounts({ important: true });
  const write = useChangeReadState();
  const open = useOpenNotification();

  const refused = [
    list.error,
    counts.error,
    breakdown.error,
    important.error,
  ].find((error) => inboxReadDenied(error));

  const denied = refused !== undefined;
  const data = denied ? undefined : list.data;
  const rows = data?.pages.flatMap((page) => page.items) ?? [];
  const selection = useInboxSelection(list, rows, scope);

  const groups = denied ? undefined : breakdown.data?.groups;

  const failure = refused ?? list.error;

  const writeError =
    write.error && writeProblem(toApiError(write.error), "notification");

  const openError =
    open.error && problemMessage(toApiError(open.error), "linked record");

  const filterCount = [
    filters.from !== undefined,
    Boolean(filters.types?.length),
    onlyImportant === true,
  ].filter(Boolean).length;

  async function markOpened(id: string) {
    try {
      await write.mutateAsync({ id, read: true });
    } catch {
      toast.error("Could not mark the notification as read.");
    }
  }

  return {
    search,
    unread,
    list,
    denied,
    data,
    scope,
    countUncertain: counts.isFetching || counts.isError,
    count: denied ? null : (counts.data?.total ?? null),
    importantCount: denied
      ? null
      : unreadCount(important.data?.groups, filters),
    groups,
    people,
    rows,
    selection,
    busy: write.isPending || open.isPending || selection.busy,
    filterCount,
    filtered: filterCount > 0,
    error: failure && toApiError(failure),
    actionError: writeError ?? openError,
    changeFilters: (next: typeof search, clear = false) => {
      write.reset();
      open.reset();

      changeFilters(next, clear);
    },
    retry: () => {
      void list.refetch();
      void counts.refetch({ cancelRefetch: false });
      void breakdown.refetch({ cancelRefetch: false });
      void important.refetch({ cancelRefetch: false });
    },
    markMatchingRead: () => {
      open.reset();
      write.mutate({ filters });
    },
    changeReadState: (item: (typeof rows)[number]) => {
      open.reset();
      write.mutate({ id: item.id, read: !item.isRead });
    },
    openTarget: (item: (typeof rows)[number], newTab: boolean) => {
      write.reset();
      open.mutate(item, {
        onSuccess: (target) => {
          if (!session.current) return;

          // The read-only demo would refuse it, and the person did not ask.
          if (!item.isRead && !import.meta.env.DEMO) void markOpened(item.id);

          if (!newTab) void navigate(target);
        },
      });
    },
  };
}
