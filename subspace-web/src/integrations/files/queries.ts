import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { FileBlobCache } from "@/lib/files/blob-cache.ts";

import { fetchIssueFile, fetchProjectDocument } from "./api.ts";
import { contentKeys } from "./keys.ts";

import type { Services } from "@/app/services.ts";

/**
 * File bytes and documents for thumbnails and the viewer. The bytes live in
 * one `FileBlobCache` per set of services, so a thumbnail and the viewer
 * share one fetch and one object URL; the queries here only track loading
 * and failures. Every access reset (sign-out, an expired session, an access
 * change) empties the cache, revokes its object URLs and forgets these
 * queries, so nothing read under the old access shows again.
 */

const caches = new WeakMap<Services, FileBlobCache>();

/** The file cache for these services, registered with their access resets. */
export function fileCacheFor(services: Services): FileBlobCache {
  const existing = caches.get(services);

  if (existing !== undefined) return existing;

  const cache = new FileBlobCache();

  caches.set(services, cache);
  services.accessResets.register(() => {
    cache.clearAll();
    services.queryClient.removeQueries({ queryKey: contentKeys.all });
  });

  return cache;
}

export function useFileCache() {
  return fileCacheFor(useServices());
}

/** An issue file's bytes, from the cache or the API. */
export function fileQuery(services: Services, url: string) {
  const cache = fileCacheFor(services);

  return queryOptions({
    queryKey: contentKeys.file(url),
    queryFn: async () =>
      cache.load(url, async () => fetchIssueFile(services.api, url)),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });
}

/** An issue file's bytes once `enabled`. */
export function useFileBytes(url: string, enabled = true) {
  const services = useServices();

  return useQuery({ ...fileQuery(services, url), enabled });
}

export function projectDocumentQuery(
  services: Services,
  projectKey: string,
  documentId: string,
) {
  return queryOptions({
    queryKey: contentKeys.projectDocument(projectKey, documentId),
    queryFn: async () =>
      fetchProjectDocument(services.api, projectKey, documentId),
  });
}

/** A project document's content, for the viewer. */
export function useProjectDocument(projectKey: string, documentId: string) {
  const services = useServices();

  return useQuery(projectDocumentQuery(services, projectKey, documentId));
}
