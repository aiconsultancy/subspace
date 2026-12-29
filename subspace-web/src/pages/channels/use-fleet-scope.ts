import { useInitiativeScope } from "@/lib/hooks/use-initiative-scope.ts";

/** Each descendant may inherit its fleets or override them. A fleet is included once, in full. */
export function useFleetScope() {
  const scope = useInitiativeScope();
  const global = scope.initiativeId === null;

  const ids = new Set(
    scope.initiatives.flatMap((item) => item.effectiveFleetIds ?? []),
  );

  return {
    scope,
    pending: !global && scope.pending,
    error: global ? null : scope.error,
    includes: ({ id }: { readonly id: string }) =>
      global || (scope.selected !== undefined && ids.has(id)),
  };
}
