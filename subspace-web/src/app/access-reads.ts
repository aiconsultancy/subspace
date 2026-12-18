/**
 * The reads of single records, made under the person's access. When that
 * access changes they are reset, not only refreshed: a page opened after
 * the change shows none of them until the API has answered again, so a
 * record the person can no longer read never renders from the cache. An
 * ordinary refresh still keeps the last good data.
 */
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { documentKeys } from "@/integrations/documents/keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { refKeys } from "@/integrations/refs/keys.ts";
import { clearMermaidCache } from "@/lib/markdown/mermaid-renderer.ts";

import type { QueryClient } from "@tanstack/react-query";

const recordReads = [
  // Resolved key tiles, with the records they name.
  refKeys.all,
  issueKeys.details,
  decisionKeys.details,
  documentKeys.issueDocuments,
  // A project's own reads, its documents among them.
  projectKeys.perProject,
] as const;

/** Forgets every record read under the access that just changed. */
export function forgetRecordReads(queryClient: QueryClient) {
  for (const queryKey of recordReads)
    void queryClient.resetQueries({ queryKey });

  clearMermaidCache();
}
