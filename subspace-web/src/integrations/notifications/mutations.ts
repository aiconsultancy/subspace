import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { markMatchingRead, markNotification } from "./api.ts";
import { notificationKeys } from "./keys.ts";

import type { SessionScope } from "@/app/access-resets.ts";
import type { NotificationFilters } from "./types.ts";

type ReadChange =
  | { readonly filters: NotificationFilters }
  | { readonly id: string; readonly read: boolean };

export function useChangeReadState() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (change: ReadChange) => {
      await ("filters" in change
        ? markMatchingRead(api, change.filters)
        : markNotification(api, change.id, change.read));
    },
    onSettled: async () =>
      queryClient.invalidateQueries({ queryKey: notificationKeys.all }),
  });
}

interface SelectedChange {
  readonly read: boolean;
  readonly selected: ReadonlySet<string>;
  readonly scope: SessionScope;
}

export function useMarkSelected(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationKey: ["markNotifications", key],
    mutationFn: async ({ selected, read, scope }: SelectedChange) => {
      const failed = new Set<string>();
      const queue = [...selected];

      // Bound the number of simultaneous writes. Never dispatch a queued
      // request after a session or access change.
      async function worker(): Promise<void> {
        const id = queue.pop();

        if (!id || !scope.current) return;

        try {
          await markNotification(api, id, read);
        } catch {
          failed.add(id);
        }

        return worker();
      }

      await Promise.all([worker(), worker(), worker()]);

      if (scope.current)
        await queryClient.invalidateQueries({ queryKey: notificationKeys.all });

      if (!scope.current) return;

      return failed;
    },
  });
}
