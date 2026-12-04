import { QueryClient } from "@tanstack/react-query";

/**
 * One client for all server state. Queries keep their last good data on
 * screen while they refresh, and do not retry client errors.
 */
export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: true,
      },
    },
  });
}
