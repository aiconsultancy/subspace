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

  const read = useMutation({
    mutationFn: async (item: NotificationItem) =>
      notificationLink(item, await readNotificationKey(services, item)),
  });

  async function markRead(id: string) {
    try {
      await write.mutateAsync({ id, read: true });
    } catch {
      toast.error("Could not mark the notification as read.");
    }
  }

  return {
    isPending: read.isPending || write.isPending,
    problem:
      read.error && problemMessage(toApiError(read.error), "linked record"),
    reset: read.reset,
    /** `wanted` tells, once the record is read, whether to go on. */
    open: (item: NotificationItem, newTab: boolean, wanted = () => true) => {
      const session = services.accessResets.scope();

      write.reset();
      read.mutate(item, {
        onSuccess: (link) => {
          if (!session.current || !wanted()) return;

          // The read-only demo would refuse it, and the person did not ask.
          if (!item.isRead && !import.meta.env.DEMO) void markRead(item.id);

          if (!newTab && link) void navigate(link);
        },
      });
    },
  };
}
