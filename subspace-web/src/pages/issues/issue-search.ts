import { readIssueLayout, storedIssueLayout } from "@/lib/issue-layout.ts";
import { readIssueType } from "@/lib/issue-type.ts";
import { PROJECT_KEY_PATTERN } from "@/lib/refs/ref-pattern.ts";
import { readBoolean, readString } from "@/lib/search-params.ts";
import { maxSearchLength, readIssuePriority } from "@/pages/issues/filters.ts";

import { readProjectEvidenceSearch } from "@/pages/project-evidence/search.ts";

import type { ProjectEvidenceSearch } from "@/pages/project-evidence/search.ts";
import type { IssueLayout } from "@/lib/issue-layout.ts";
import type { IssueFilters } from "@/pages/issues/filters.ts";

export interface IssuesSearch extends IssueFilters {
  readonly project?: string | undefined;
  readonly view?: string | undefined;
  /** List or board for this visit, without changing the saved choice. */
  readonly layout?: IssueLayout | undefined;
}

function readId(value: unknown) {
  const id = readString(value);

  return id !== undefined &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id)
    ? id.toLowerCase()
    : undefined;
}

/** Accept old single-value links and canonicalise the new sets. */
function readPeople(value: unknown) {
  const values: unknown[] = Array.isArray(value) ? value : [value];
  const people = new Set<string>();

  for (const item of values) {
    const person = item === "me" || item === "none" ? item : readId(item);

    if (person !== undefined) people.add(person);
  }

  return people.size > 0 ? [...people].toSorted() : undefined;
}

type SearchInput = Partial<Record<keyof IssuesSearch, unknown>>;

export function readIssuesSearch(
  search: SearchInput,
  trackersOnly = false,
): IssuesSearch {
  return {
    project: readString(search["project"]),
    view: readString(search["view"]),
    type: trackersOnly ? undefined : readIssueType(search["type"]),
    hasEvidence: readBoolean(search["hasEvidence"]),
    q: readString(search["q"])?.slice(0, maxSearchLength),
    priority: readIssuePriority(search["priority"]),
    assignee: readPeople(search["assignee"]),
    owner: readPeople(search["owner"]),
    label: readId(search["label"]),
    layout: readIssueLayout(search["layout"]),
  };
}

export interface IssueReturnSearch
  extends
    IssuesSearch,
    Pick<ProjectEvidenceSearch, "state" | "groupBy" | "addedBy"> {
  readonly fromEvidence?: true | undefined;
}

type ReturnInput = Partial<Record<keyof IssueReturnSearch, unknown>>;

/** Issue links can be opened in a new tab, outside this visit's history. */
export function readIssueReturn(search: ReturnInput): IssueReturnSearch {
  const project = readString(search.project)?.toUpperCase();

  if (!project || !PROJECT_KEY_PATTERN.test(project)) return {};

  if (search.fromEvidence === true)
    return {
      ...readProjectEvidenceSearch(search),
      project,
      fromEvidence: true,
    };

  return { ...readIssuesSearch(search), project };
}

/** The project Issues view after applying its layout preference. */
export function projectIssueReturnSearch(
  project: string,
  search: IssuesSearch,
) {
  return readIssueReturn({
    ...search,
    project,
    layout: search.layout ?? storedIssueLayout(),
  });
}
