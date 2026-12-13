import {
  queryOptions,
  replaceEqualDeep,
  useQuery,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { contentKeys } from "@/integrations/files/keys.ts";
import { fileCacheFor } from "@/integrations/files/queries.ts";
import { invalidateProjectEvidence } from "@/integrations/project-evidence/invalidation.ts";

import { fetchIssue, fetchIssueEvidence } from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { Services } from "@/app/services.ts";
import type {
  EvidenceMediaSnapshot,
  IssueDetail,
  IssueEvidence,
} from "./types.ts";

export function issueEvidenceQuery(services: Services, key: string) {
  return queryOptions({
    queryKey: issueKeys.issueEvidence(key),
    structuralSharing: (previous, next) => {
      // TanStack erases the types at this callback boundary. The query and its writers share EvidenceList.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const [before, after] = [previous, next] as [
        EvidenceList | undefined,
        EvidenceList,
      ];

      if (before === undefined) return after;

      const entries = new Map(before.items.map((entry) => [entry.id, entry]));

      const items = after.items.map((entry) => {
        const current = entries.get(entry.id);

        return current === undefined ? entry : mergeEntry(current, entry, true);
      });

      return replaceEqualDeep(before, { ...after, items });
    },
    queryFn: async () => {
      watchIssueEvidence(services);

      return fetchIssueEvidence(services.api, key);
    },
  });
}

export function useIssueEvidence(key: string) {
  return useQuery(issueEvidenceQuery(useServices(), key));
}

/** Reads an issue's evidence and activity again, both keyed by the issue's UUID. */
export async function refreshIssueEvidence(
  queryClient: QueryClient,
  issueId: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: issueKeys.issueEvidence(issueId),
    }),
    queryClient.invalidateQueries({ queryKey: issueKeys.activity(issueId) }),
  ]);
}

const goneKinds: ReadonlySet<string> = new Set([
  "issueNotFound",
  "evidenceNotFound",
  "evidenceImageNotFound",
  "evidenceRemoved",
]);

/** An API error saying the evidence's issue, entry or screenshot has gone. */
export const evidenceGone = ({ kind }: { readonly kind: string }) =>
  goneKinds.has(kind);

/** Whether the cached entry already lists the screenshot uploaded with this key. */
export function evidenceKeyPublished(
  queryClient: QueryClient,
  { key, evidenceId }: { readonly key: string; readonly evidenceId: string },
  idempotencyKey: string,
) {
  return (
    evidenceList(queryClient, key)
      ?.state.data?.items.find(({ id }) => id === evidenceId)
      ?.media.some((image) => image.idempotencyKey === idempotencyKey) ?? false
  );
}

/** Calls back whenever a cached evidence list changes. */
export function onEvidenceListChange(
  queryClient: QueryClient,
  listener: () => void,
) {
  const [area, detail, , evidence] = issueKeys.issueEvidence("");

  return queryClient.getQueryCache().subscribe((event) => {
    const query: EvidenceQuery = event.query;
    const key = query.queryKey;

    if (key[0] === area && key[1] === detail && key[3] === evidence) listener();
  });
}

/**
 * The project the issue is in now, from its most recently read detail. A queued write keeps
 * only the issue's UUID, so after a move this names the destination project.
 */
function currentProject(queryClient: QueryClient, issueId: string) {
  const [area, detail] = issueKeys.details;
  let latest: { project: string; at: number } | undefined;

  for (const query of queryClient.getQueryCache().findAll({
    queryKey: issueKeys.details,
  })) {
    const { queryKey, state } = query;
    // TanStack erases the types here; an issue detail key holds an IssueDetail.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const issue = state.data as IssueDetail | undefined;

    if (
      queryKey.length === 3 &&
      queryKey[0] === area &&
      queryKey[1] === detail &&
      issue?.id === issueId &&
      (latest === undefined || state.dataUpdatedAt > latest.at)
    )
      latest = { project: issue.projectKey, at: state.dataUpdatedAt };
  }

  return latest?.project;
}

/**
 * The issue's current project: from its cached detail, else read by its UUID, which survives a
 * move. A failed read leaves the project unknown, and its Evidence page as it was.
 */
async function projectOf(
  { api, queryClient }: Pick<Services, "api" | "queryClient">,
  issueId: string,
) {
  const cached = currentProject(queryClient, issueId);

  if (cached !== undefined) return cached;

  try {
    const issue = await fetchIssue(api, issueId);

    return issue.projectKey;
  } catch {
    return null;
  }
}

async function refreshProjectEvidence(
  services: Pick<Services, "api" | "queryClient">,
  issueId: string,
) {
  const project = await projectOf(services, issueId);

  if (project !== null)
    invalidateProjectEvidence(services.queryClient, project);
}

/** Refreshes the issue and the views affected by a successful evidence write. */
export async function refreshIssueEvidenceAfterWrite(
  services: Pick<Services, "api" | "queryClient">,
  issueId: string,
) {
  const { queryClient } = services;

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

  await Promise.all([
    refreshProjectEvidence(services, issueId),
    refreshIssueEvidence(queryClient, issueId),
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
  readonly seenEntries: Set<string>;
  // This is a useSyncExternalStore snapshot, so changes replace the set.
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

export function cachedEvidenceEntry(
  queryClient: QueryClient,
  key: string,
  id: string,
) {
  return evidenceList(queryClient, key)?.state.data?.items.find(
    (entry) => entry.id === id,
  );
}

/** Uses the saved entry as a fallback unless a complete read confirmed its removal. */
export function evidenceEntryAfterSave(
  queryClient: QueryClient,
  key: string,
  saved: IssueEvidence,
) {
  if (evidenceEntryWasRemoved(queryClient, key, saved.id)) return null;

  return cachedEvidenceEntry(queryClient, key, saved.id) ?? saved;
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
  const seenEntries = previous?.seenEntries ?? new Set<string>();
  const removedEntries = previous?.removedEntries ?? noRemovedEntries;

  snapshots.set(query, {
    entries: after.items,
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

  updateIssueEvidence(services, key, (entries) => {
    if (entries.some(({ id }) => id === entry.id))
      return entries.map((current) =>
        current.id === entry.id ? mergeEntry(current, entry, false) : current,
      );

    return evidenceEntryWasRemoved(services.queryClient, key, entry.id)
      ? entries
      : [entry, ...entries];
  });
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

function mergeMedia(
  current: IssueEvidence,
  snapshot: EvidenceMediaSnapshot,
  read: boolean,
) {
  const before = current.mediaRevision;
  const after = snapshot.mediaRevision;

  if (after > before || (after === before && read))
    return { ...current, ...snapshot };

  return current;
}

function mergeEntry(
  current: IssueEvidence,
  entry: IssueEvidence,
  read: boolean,
) {
  const fields = entry.version >= current.version ? entry : current;

  const media = mergeMedia(
    current,
    {
      media: entry.media,
      mediaRevision: entry.mediaRevision,
    },
    read,
  );

  return { ...fields, media: media.media, mediaRevision: media.mediaRevision };
}

export function applyEvidenceEdit(
  services: Services,
  key: string,
  entry: IssueEvidence,
) {
  updateIssueEvidence(services, key, (entries) =>
    entries.map((current) =>
      current.id === entry.id ? mergeEntry(current, entry, false) : current,
    ),
  );
}

export function applyEvidenceMedia(
  services: Services,
  key: string,
  evidenceId: string,
  snapshot: EvidenceMediaSnapshot,
) {
  updateIssueEvidence(services, key, (entries) =>
    entries.map((current) =>
      current.id === evidenceId
        ? mergeMedia(current, snapshot, false)
        : current,
    ),
  );
}
