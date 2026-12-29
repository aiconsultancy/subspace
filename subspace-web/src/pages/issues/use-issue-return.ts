import {
  useListReturn,
  useRecordListReturn,
} from "@/components/patterns/use-list-return.ts";
import { linkOptions, useMatch, useSearch } from "@tanstack/react-router";

import type { Crumb } from "@/components/patterns/Breadcrumbs.tsx";
import { readIssuesSearch } from "./issue-search.ts";
import type { IssuesSearch } from "./issue-search.ts";
import { PROJECT_KEY_PATTERN } from "@/lib/refs/ref-pattern.ts";

/** Project rows can be opened in a new tab, outside this visit's history. */
export function readIssueReturn(search: Record<string, unknown>): IssuesSearch {
  const validated = readIssuesSearch(search);

  return validated.project && PROJECT_KEY_PATTERN.test(validated.project)
    ? validated
    : {};
}

export function useProjectIssueSearch() {
  const list = useMatch({
    from: "/_shell/projects/$projectKey/issues",
    shouldThrow: false,
  });

  return list ? { ...list.search, project: list.params.projectKey } : {};
}

export function useIssueOrigin() {
  const search = useSearch({ from: "/_shell/issues/$issueKey" });
  const remembered = useListReturn();

  return search.project ? issueReturnCrumb(search, false, true) : remembered;
}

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
