import { contentKeys } from "@/integrations/files/keys.ts";
import { fileCacheFor } from "@/integrations/files/queries.ts";

import { issueKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { Services } from "@/app/services.ts";
import type { IssueEvidence } from "./types.ts";

export async function refreshIssueEvidence(
  queryClient: QueryClient,
  key: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: issueKeys.issueEvidence(key) }),
    queryClient.invalidateQueries({ queryKey: issueKeys.activity(key) }),
  ]);
}

export function evictRemovedEvidenceImages(
  services: Services,
  before: readonly IssueEvidence[],
  after: readonly IssueEvidence[],
) {
  const kept = new Set(
    after.flatMap(({ media }) => media.map(({ url }) => url)),
  );

  for (const { media } of before) {
    for (const { url } of media) {
      if (kept.has(url)) continue;

      const cache = fileCacheFor(services);

      cache.forget(url);
      cache.revokeUrl(url);
      services.queryClient.removeQueries({ queryKey: contentKeys.file(url) });
    }
  }
}

export function updateIssueEvidence(
  services: Services,
  key: string,
  update: (entries: readonly IssueEvidence[]) => readonly IssueEvidence[],
) {
  const queryKey = issueKeys.issueEvidence(key);

  const before =
    services.queryClient.getQueryData<readonly IssueEvidence[]>(queryKey);

  if (before === undefined) return;

  const after = update(before);

  services.queryClient.setQueryData(queryKey, after);
  evictRemovedEvidenceImages(services, before, after);
}
