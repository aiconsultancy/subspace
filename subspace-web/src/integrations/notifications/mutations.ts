import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { markMatchingRead, markNotification } from "./api.ts";
import { notificationKeys } from "./keys.ts";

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
