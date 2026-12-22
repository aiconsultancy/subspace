/**
 * The reads of single records, made under the person's access. When that
 * access changes they are reset, not only refreshed: a page opened after
 * the change shows none of them until the API has answered again, so a
 * record the person can no longer read never renders from the cache. An
 * ordinary refresh still keeps the last good data.
 */
import { decisionReads } from "@/integrations/decisions/read-keys.ts";
import { documentReads } from "@/integrations/documents/read-keys.ts";
import { initiativeReads } from "@/integrations/initiatives/read-keys.ts";
import { issueReads } from "@/integrations/issues/read-keys.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { refKeys } from "@/integrations/refs/keys.ts";
import { clearMermaidCache } from "@/lib/markdown/mermaid-reset.ts";

import type { QueryClient } from "@tanstack/react-query";

const recordReads = [
  initiativeReads,
  // Resolved key tiles, with the records they name.
  refKeys.all,
  issueReads,
  decisionReads,
  documentReads,
  // A project's own reads, its documents among them.
  projectKeys.perProject,
] as const;

/** Forgets every record read under the access that just changed. */
export function forgetRecordReads(queryClient: QueryClient) {
  for (const queryKey of recordReads)
    void queryClient.resetQueries({ queryKey });

  clearMermaidCache();
}
