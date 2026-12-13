import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ProjectEvidenceSnapshot } from "@/integrations/project-evidence/types.ts";

/** Seeds an inactive Project evidence query and reports whether a write invalidated it. */
export function watchProjectEvidence(
  queryClient: QueryClient,
  project: string,
) {
  const evidenceKey = projectEvidenceKeys.list(project, {
    state: "all",
    groupBy: "tracker",
    addedBy: "anyone",
    q: "",
  });

  queryClient.setQueryData<ProjectEvidenceSnapshot>(evidenceKey, {
    pages: [
      {
        groups: [],
        items: [],
        summary: {
          issuesWithEvidence: 0,
          entries: 0,
          completedWithoutEvidence: 0,
        },
        nextCursor: "first-cursor",
      },
    ],
    pageParams: [undefined],
  });

  return () => queryClient.getQueryState(evidenceKey)?.isInvalidated;
}
