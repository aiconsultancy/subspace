import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import type { QueryKey } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";

interface Reread {
  /** What is read again before the write counts as done. */
  readonly keys: readonly QueryKey[];
  /** What is read again without anybody waiting for it. */
  readonly later?: readonly QueryKey[];
}

/** A write that makes lists stale. A refusal means that they already were. */
export function useDocumentWrite<Data, Variables>(
  { keys, later = [] }: Reread,
  write: (api: ApiClient, variables: Variables) => Promise<Data>,
) {
  const { api, queryClient, sessionResets } = useServices();

  const refresh = async () => {
    for (const queryKey of later)
      void queryClient.invalidateQueries({ queryKey });

    await Promise.all(
      keys.map(async (queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
  };

  return useSessionMutation(sessionResets, {
    // Without a network it fails and says so. It must not go out later.
    networkMode: "always",
    mutationFn: async (variables: Variables) => write(api, variables),
    onSuccess: refresh,
    // Nobody waits for the lists to learn that a write failed.
    onError: () => {
      void refresh();
    },
  });
}
