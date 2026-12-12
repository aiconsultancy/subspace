import { queryOptions, useQuery } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { contentKeys } from "@/integrations/files/keys.ts";
import { fileCacheFor } from "@/integrations/files/queries.ts";
import { invalidateProjectEvidence } from "@/integrations/project-evidence/invalidation.ts";

import { fetchIssueEvidence } from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { Services } from "@/app/services.ts";
import type { IssueDetail, IssueEvidence } from "./types.ts";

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

/** Refreshes the issue and the views affected by a successful evidence write. */
export async function refreshIssueEvidenceAfterWrite(
  queryClient: QueryClient,
  key: string,
) {
  const project =
    queryClient.getQueryData<IssueDetail>(issueKeys.detail(key))?.projectKey ??
    key.slice(0, key.lastIndexOf("-"));

  const dependentLists = {
    queryKey: issueKeys.all,
    predicate: ({ queryKey: [, kind, filters] }: { queryKey: QueryKey }) =>
      (kind === issueKeys.lists[1] || kind === issueKeys.counts[1]) &&
      typeof filters === "object" &&
      filters !== null &&
      "hasEvidence" in filters &&
      filters.hasEvidence !== undefined,
  };

  // An in-flight read could otherwise publish its result after invalidation.
  void queryClient.cancelQueries(dependentLists);
  invalidateProjectEvidence(queryClient, project);

  await Promise.all([
    refreshIssueEvidence(queryClient, key),
    queryClient.invalidateQueries(dependentLists),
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

interface EvidenceQuery {
  readonly queryKey: QueryKey;
  readonly state: { readonly data: unknown };
}

interface EvidenceListSnapshot {
  readonly entries: readonly IssueEvidence[];
  readonly fetched: EvidenceList | undefined;
  readonly removedMedia: Set<string>;
  readonly seenEntries: Set<string>;
  readonly removedEntries: ReadonlySet<string>;
}

const snapshots = new WeakMap<EvidenceQuery, EvidenceListSnapshot>();
const watched = new WeakSet<Services>();
const noRemovedEntries: ReadonlySet<string> = new Set();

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

function removedEvidenceEntries(queryClient: QueryClient, key: string) {
  const query = evidenceList(queryClient, key);

  return (
    (query === undefined ? undefined : snapshots.get(query)?.removedEntries) ??
    noRemovedEntries
  );
}

/** A removal succeeded or a complete read confirmed that the entry was gone. */
export function evidenceEntryWasRemoved(
  queryClient: QueryClient,
  key: string,
  id: string,
) {
  return removedEvidenceEntries(queryClient, key).has(id);
}

export function useRemovedEvidenceEntries(key: string) {
  const services = useServices();
  const { queryClient } = services;

  const subscribe = useCallback(
    (onChange: () => void) => {
      watchIssueEvidence(services);

      return queryClient.getQueryCache().subscribe(onChange);
    },
    [queryClient, services],
  );

  const read = () => removedEvidenceEntries(queryClient, key);

  return useSyncExternalStore(subscribe, read, read);
}

/** Uses the saved entry as a fallback unless a complete read confirmed its removal. */
export function evidenceEntryAfterSave(
  queryClient: QueryClient,
  key: string,
  saved: IssueEvidence,
) {
  if (evidenceEntryWasRemoved(queryClient, key, saved.id)) return null;

  const entries = evidenceList(queryClient, key)?.state.data?.items;

  return entries?.find(({ id }) => id === saved.id) ?? saved;
}

function trackRemovedEntries(
  { items, more }: EvidenceList,
  seen: Set<string>,
  removed: ReadonlySet<string>,
) {
  if (more) {
    for (const { id } of items) seen.add(id);

    return removed;
  }

  const present = new Set(items.map(({ id }) => id));
  const next = new Set(removed);

  for (const id of seen) if (!present.has(id)) next.add(id);

  seen.clear();

  for (const id of present) {
    seen.add(id);
    next.delete(id);
  }

  return next.size === removed.size && [...next].every((id) => removed.has(id))
    ? removed
    : next;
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
    const query: EvidenceQuery = event.query;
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

    recordEvidenceList(services, query, after, event.action.manual === true);
  });
}

function recordEvidenceList(
  services: Services,
  query: EvidenceQuery,
  after: EvidenceList,
  manual: boolean,
) {
  const previous = snapshots.get(query);
  const removedMedia = previous?.removedMedia ?? new Set<string>();
  const seenEntries = previous?.seenEntries ?? new Set<string>();
  const removedEntries = previous?.removedEntries ?? noRemovedEntries;

  if (!manual) trackRemovedMedia(previous?.fetched?.items, after, removedMedia);

  snapshots.set(query, {
    entries: after.items,
    fetched: manual ? previous?.fetched : after,
    removedMedia,
    seenEntries,
    removedEntries: manual
      ? removedEntries
      : trackRemovedEntries(after, seenEntries, removedEntries),
  });

  if (previous !== undefined && previous.entries !== after.items)
    evictRemovedEvidenceImages(services, previous.entries, after.items);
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

/** A successful creation counts as seen even before the next list read. */
export function addCachedEvidenceEntry(
  services: Services,
  key: string,
  entry: IssueEvidence,
) {
  const query = evidenceList(services.queryClient, key);

  if (query !== undefined) snapshots.get(query)?.seenEntries.add(entry.id);

  updateIssueEvidence(services, key, (entries) =>
    entries.some(({ id }) => id === entry.id) ? entries : [entry, ...entries],
  );
}

export function removeCachedEvidenceEntry(
  services: Services,
  key: string,
  id: string,
) {
  const query = evidenceList(services.queryClient, key);
  const snapshot = query === undefined ? undefined : snapshots.get(query);

  if (query !== undefined && snapshot !== undefined)
    snapshots.set(query, {
      ...snapshot,
      removedEntries: new Set([...snapshot.removedEntries, id]),
    });

  updateIssueEvidence(services, key, (entries) =>
    entries.filter((entry) => entry.id !== id),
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
