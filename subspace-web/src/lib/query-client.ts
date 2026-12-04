import { QueryClient } from "@tanstack/react-query";

import { isApiError } from "@/lib/api/errors.ts";

const maxRetries = 2;

/* Answers that another try will not change. */
const final = new Set([
  "unauthorised",
  "accessRequired",
  "forbidden",
  "notFound",
  "versionConflict",
  "refused",
  "invalid",
  "gone",
]);

/** Retries network and server failures twice; never a client error. */
export function shouldRetry(failureCount: number, error: unknown) {
  if (isApiError(error) && final.has(error.kind)) return false;

  return failureCount < maxRetries;
}

/**
 * One client for all server state. Queries keep their last good data on
 * screen while they refresh (a failed refetch keeps it too), and do not
 * retry client errors. Mutations never retry.
 */
export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        retry: shouldRetry,
      },
      mutations: { retry: false },
    },
  });
}
