import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { contentKeys } from "@/integrations/files/keys.ts";
import { fileCacheFor } from "@/integrations/files/queries.ts";

import { fetchIssueEvidence } from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { Services } from "@/app/services.ts";
import type { IssueEvidence } from "./types.ts";

export function issueEvidenceQuery(services: Services, key: string) {
  return queryOptions({
    queryKey: issueKeys.issueEvidence(key),
    queryFn: async () => {
      watchIssueEvidence(services);

      return fetchIssueEvidence(services.api, key);
    },
  });
}

export function useIssueEvidence(key: string) {
  return useQuery(issueEvidenceQuery(useServices(), key));
}

export async function refreshIssueEvidence(
  queryClient: QueryClient,
  key: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: issueKeys.issueEvidence(key) }),
    queryClient.invalidateQueries({ queryKey: issueKeys.activity(key) }),
  ]);
}

function evictRemovedEvidenceImages(
  services: Services,
  before: readonly IssueEvidence[],
  after: readonly IssueEvidence[],
) {
  const kept = new Set(
    after.flatMap(({ media }) => media.map(({ url }) => url)),
  );

  const removed = before.flatMap(({ media }) =>
    media.filter(({ url }) => !kept.has(url)),
  );

  if (removed.length === 0) return;

  const cache = fileCacheFor(services);

  for (const { url } of removed) {
    cache.forget(url);
    cache.revokeUrl(url);
    services.queryClient.removeQueries({ queryKey: contentKeys.file(url) });
  }
}

type EvidenceList = Awaited<ReturnType<typeof fetchIssueEvidence>>;

interface EvidenceListSnapshot {
  readonly entries: readonly IssueEvidence[];
  readonly fetched: EvidenceList | undefined;
  readonly removedMedia: Set<string>;
}

const snapshots = new WeakMap<object, EvidenceListSnapshot>();
const watched = new WeakSet<Services>();

function evidenceList(queryClient: QueryClient, key: string) {
  return queryClient.getQueryCache().find<EvidenceList>({
    queryKey: issueKeys.issueEvidence(key),
  });
}

/** A removal succeeded or a later read showed that the image was gone. */
export function evidenceImageWasRemoved(
  queryClient: QueryClient,
  key: string,
  id: string,
) {
  const query = evidenceList(queryClient, key);

  return (
    query !== undefined && snapshots.get(query)?.removedMedia.has(id) === true
  );
}

/** Uses the saved entry as a fallback when a successful read is unavailable. */
export function evidenceEntryAfterSave(
  queryClient: QueryClient,
  key: string,
  saved: IssueEvidence,
) {
  const query = evidenceList(queryClient, key);
  const latest = query?.state.data?.items.find(({ id }) => id === saved.id);

  if (latest !== undefined) return latest;

  const fetched =
    query === undefined ? undefined : snapshots.get(query)?.fetched;

  if (
    query?.state.status === "success" &&
    fetched?.more === false &&
    fetched.items.every(({ id }) => id !== saved.id)
  )
    return null;

  return saved;
}

function trackRemovedMedia(
  before: readonly IssueEvidence[] | undefined,
  { items, more }: EvidenceList,
  removed: Set<string>,
) {
  const present = new Set(
    items.flatMap(({ media }) => media.map(({ id }) => id)),
  );

  const readEntries = more ? new Set(items.map(({ id }) => id)) : undefined;

  for (const id of present) removed.delete(id);

  for (const { id: entryId, media } of before ?? []) {
    if (readEntries?.has(entryId) === false) continue;

    for (const { id } of media) if (!present.has(id)) removed.add(id);
  }
}

/** Watches evidence writes and refreshes for as long as these services live. */
function watchIssueEvidence(services: Services) {
  if (watched.has(services)) return;

  watched.add(services);

  const { queryClient } = services;
  const [area, detail, , evidence] = issueKeys.issueEvidence("");

  queryClient.getQueryCache().subscribe((event) => {
    const query: {
      readonly queryKey: QueryKey;
      readonly state: { readonly data: unknown };
    } = event.query;

    const key = query.queryKey;

    if (
      key.length !== 4 ||
      key[0] !== area ||
      key[1] !== detail ||
      key[3] !== evidence
    )
      return;

    if (event.type === "removed" || query.state.data === undefined) {
      snapshots.delete(query);

      return;
    }

    if (event.type !== "updated" || event.action.type !== "success") return;

    const after = queryClient.getQueryData<EvidenceList>(key);

    if (after === undefined) return;

    const previous = snapshots.get(query);
    const removedMedia = previous?.removedMedia ?? new Set<string>();

    if (!event.action.manual)
      trackRemovedMedia(previous?.fetched?.items, after, removedMedia);

    snapshots.set(query, {
      entries: after.items,
      fetched: event.action.manual ? previous?.fetched : after,
      removedMedia,
    });

    if (previous !== undefined && previous.entries !== after.items)
      evictRemovedEvidenceImages(services, previous.entries, after.items);
  });
}

export function updateIssueEvidence(
  services: Services,
  key: string,
  update: (entries: readonly IssueEvidence[]) => readonly IssueEvidence[],
) {
  services.queryClient.setQueryData<EvidenceList>(
    issueKeys.issueEvidence(key),
    (before) =>
      before === undefined
        ? undefined
        : { ...before, items: update(before.items) },
  );
}

/** Records a successful removal before a pending upload can settle. */
export function removeCachedEvidenceImage(
  services: Services,
  key: string,
  evidenceId: string,
  mediaId: string,
) {
  const query = evidenceList(services.queryClient, key);

  if (query !== undefined) snapshots.get(query)?.removedMedia.add(mediaId);

  updateIssueEvidence(services, key, (entries) =>
    entries.map((entry) =>
      entry.id === evidenceId
        ? { ...entry, media: entry.media.filter(({ id }) => id !== mediaId) }
        : entry,
    ),
  );
}
