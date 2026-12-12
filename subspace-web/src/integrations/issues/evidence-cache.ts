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

interface EvidenceListSnapshot {
  readonly entries: readonly IssueEvidence[];
  readonly read: symbol | undefined;
}

const snapshots = new WeakMap<object, EvidenceListSnapshot>();
const watched = new WeakSet<Services>();

/** Identifies the last successful list read, independently of local writes. */
export function lastEvidenceRead(queryClient: QueryClient, key: string) {
  const query = queryClient.getQueryCache().find({
    queryKey: issueKeys.issueEvidence(key),
  });

  return query === undefined ? undefined : snapshots.get(query)?.read;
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

    const after = queryClient.getQueryData<readonly IssueEvidence[]>(key);

    if (after === undefined) return;

    const previous = snapshots.get(query);
    snapshots.set(query, {
      entries: after,
      read: event.action.manual ? previous?.read : Symbol("evidence list read"),
    });

    if (previous !== undefined && previous.entries !== after)
      evictRemovedEvidenceImages(services, previous.entries, after);
  });
}

export function updateIssueEvidence(
  services: Services,
  key: string,
  update: (entries: readonly IssueEvidence[]) => readonly IssueEvidence[],
) {
  services.queryClient.setQueryData<readonly IssueEvidence[]>(
    issueKeys.issueEvidence(key),
    (before) => (before === undefined ? undefined : update(before)),
  );
}
