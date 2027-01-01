import { QueryClient, focusManager } from "@tanstack/react-query";

import { isApiError } from "@/lib/api/errors.ts";

import type { InvalidateQueryFilters } from "@tanstack/react-query";
import type { ApiErrorKind } from "@/lib/api/errors.ts";

const maxRetries = 2;

/* Answers that another try will not change. */
const final = new Set<ApiErrorKind>([
  "unauthorised",
  "accessRequired",
  "forbidden",
  "notFound",
  "issueNotFound",
  "evidenceNotFound",
  "evidenceImageNotFound",
  "versionConflict",
  "refused",
  "invalid",
  "gone",
  "evidenceRemoved",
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

/**
 * Marks the queries as old and reads again what is on screen, in place of a
 * read under way. A hidden tab reads nothing until it is seen again: the
 * query client then reads all that is old.
 */
export async function invalidateShown(
  client: QueryClient,
  filters: InvalidateQueryFilters,
) {
  return client.invalidateQueries({
    ...filters,
    refetchType: focusManager.isFocused() ? "active" : "none",
  });
}
