import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useIssue } from "@/integrations/issues/queries.ts";

import { plainExcerpt } from "./excerpt.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";

export interface Excerpt {
  /** The text, or null while the description loads or when it failed. */
  readonly text: string | null;
  readonly loading: boolean;
  /** The words come from the description, as the issue has no summary. */
  readonly fromDescription: boolean;
}

/**
 * What a preview says about an issue: its summary, or the opening of its
 * description as plain text when it has none. List rows carry no
 * description, so it is read through the issue's own detail query (cached
 * per issue). When the row shows a newer version than the cached detail,
 * as after a live change, the detail is read again.
 */
export function useIssueExcerpt(issue: IssueSummary): Excerpt {
  const { queryClient } = useServices();
  const summary = issue.summary?.trim() ?? "";
  const needed = summary === "";
  const detail = useIssue(issue.identifier, needed);

  const behind =
    detail.data !== undefined && detail.data.version < issue.version;

  useEffect(() => {
    if (needed && behind)
      void queryClient.invalidateQueries({
        queryKey: issueKeys.detail(issue.identifier),
        exact: true,
      });
  }, [needed, behind, queryClient, issue.identifier]);

  if (!needed) return { text: summary, loading: false, fromDescription: false };

  return {
    text:
      detail.data === undefined
        ? null
        : plainExcerpt(detail.data.description ?? ""),
    loading: detail.data === undefined && detail.isPending,
    fromDescription: true,
  };
}
