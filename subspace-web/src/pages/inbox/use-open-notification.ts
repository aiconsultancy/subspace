import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import { notificationLink } from "./notification-link.ts";
import { readNotificationKey } from "./notification-record.ts";

import type { useChangeReadState } from "@/integrations/notifications/mutations.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";

/**
 * Opens what a notification is about. It reads the record first, for its key,
 * so a notification whose record does not open stays unread. `write` is the
 * page's own, which it may also use for other changes.
 */
export function useOpenNotification(
  write: ReturnType<typeof useChangeReadState>,
) {
  const services = useServices();
  const navigate = useNavigate();

  const mutationFn = async (item: NotificationItem) =>
    notificationLink(item, await readNotificationKey(services, item));

  // Apart, so that a new tab does not call off what this tab waits for.
  const here = useMutation({ mutationFn });
  const elsewhere = useMutation({ mutationFn });
  const error = here.error ?? elsewhere.error;

  async function markRead(id: string) {
    try {
      await write.mutateAsync({ id, read: true });
    } catch {
      toast.error("Could not mark the notification as read.");
    }
  }

  async function openElsewhere(
    item: NotificationItem,
    finish: (link: ReturnType<typeof notificationLink>) => void,
  ) {
    try {
      finish(await elsewhere.mutateAsync(item));
    } catch {
      // `problem` says why.
    }
  }

  return {
    isPending: here.isPending || elsewhere.isPending || write.isPending,
    problem: error && problemMessage(toApiError(error), "linked record"),
    reset: () => {
      here.reset();
      elsewhere.reset();
    },
    /** `wanted` tells, once the record is read, whether to go on. */
    open: (item: NotificationItem, newTab: boolean, wanted = () => true) => {
      const session = services.accessResets.scope();

      function finish(link: ReturnType<typeof notificationLink>) {
        if (!session.current || !wanted()) return;

        // The read-only demo would refuse it, and the person did not ask.
        if (!item.isRead && !import.meta.env.DEMO) void markRead(item.id);

        if (!newTab && link) void navigate(link);
      }

      write.reset();

      for (const read of [here, elsewhere]) if (read.isError) read.reset();

      // React Query drops this callback when the person leaves the page, so
      // this tab does not pull them back. A new tab is open all the same.
      if (newTab) void openElsewhere(item, finish);
      else here.mutate(item, { onSuccess: finish });
    },
  };
}
