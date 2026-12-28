import { useMutationState } from "@tanstack/react-query";

import type { Mutation, MutationKey } from "@tanstack/react-query";

/** What is being written under a mutation key, whichever page sent it. */
export function usePendingWrites<Change>(mutationKey: MutationKey) {
  return useMutationState({
    filters: { mutationKey, status: "pending" },
    select: ({ state }: Mutation<unknown, Error, Change>) => state.variables,
  });
}
