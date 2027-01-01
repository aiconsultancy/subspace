import { cachedIdentity } from "@/integrations/identity/queries.ts";

import type { QueryClient } from "@tanstack/react-query";

/**
 * Whether the signed-in API resolves issues, decisions and documents to
 * cards. An earlier API resolves only pull requests, so read each of the
 * others through its own endpoint there.
 */
export function servesReferenceCards(queryClient: QueryClient) {
  return (
    cachedIdentity(queryClient)?.me.features.includes("referenceCards") === true
  );
}
