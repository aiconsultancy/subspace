import { useRecordListReturn } from "@/components/patterns/use-list-return.ts";
import { linkOptions } from "@tanstack/react-router";

import type { Crumb } from "@/components/patterns/Breadcrumbs.tsx";
import type { IssuesSearch } from "./issue-search.ts";

/** The search has already been validated by the Issues or Trackers route. */
export function issueReturnCrumb(
  search: IssuesSearch,
  trackersOnly: boolean,
  inProject: boolean,
): Crumb {
  const { project, ...filters } = search;

  if (inProject && project)
    return {
      label: "Issues",
      ...linkOptions({
        to: "/projects/$projectKey/issues",
        params: { projectKey: project },
        search: filters,
      }),
    };

  return {
    label: trackersOnly ? "Trackers" : "Issues",
    to: trackersOnly ? "/trackers" : "/issues",
    search: { ...search },
  };
}

/** Remember an issue or tracker list on opening a detail page. */
export function useRecordIssueReturn(
  trail: Crumb | undefined,
  projectKey?: string,
) {
  useRecordListReturn("/_shell/issues/$issueKey", trail, projectKey);
}
