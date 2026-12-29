import { useMutation } from "@tanstack/react-query";

import type { UseMutationOptions } from "@tanstack/react-query";
import type { AccessResets, SessionScope } from "@/app/access-resets.ts";

interface SessionContext<Snapshot> {
  readonly scope: SessionScope;
  readonly snapshot: Snapshot | undefined;
}

/** Allows a mutation to settle without updating a later session's cache. */
export function useSessionMutation<Data, Variables, Snapshot = undefined>(
  resets: AccessResets,
  {
    onMutate,
    onSuccess,
    onError,
    ...options
  }: Pick<
    UseMutationOptions<Data, Error, Variables, Snapshot | undefined>,
    | "mutationFn"
    | "mutationKey"
    | "networkMode"
    | "onMutate"
    | "onSuccess"
    | "onError"
    | "scope"
  >,
) {
  return useMutation<Data, Error, Variables, SessionContext<Snapshot>>({
    ...options,
    onMutate: async (variables, context) => {
      const scope = resets.scope();
      const snapshot = await onMutate?.(variables, context);

      return { scope, snapshot };
    },
    onSuccess: async (data, variables, result, context) => {
      if (result.scope.current)
        await onSuccess?.(data, variables, result.snapshot, context);
    },
    onError: async (error, variables, result, context) => {
      if (result?.scope.current)
        await onError?.(error, variables, result.snapshot, context);
    },
  });
}
