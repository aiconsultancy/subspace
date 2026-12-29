import { linkOptions } from "@tanstack/react-router";

import { PROJECT_KEY_PATTERN } from "@/lib/refs/ref-pattern.ts";
import { readBoolean } from "@/lib/search-params.ts";

import { readDecisionsSearch } from "./address-values.ts";
import { readFilters, searchFor } from "./filters.ts";

import type { DecisionsSearch } from "./filters.ts";

/** The decisions log and filters that opened a decision. */
export interface DecisionReturnSearch extends DecisionsSearch {
  readonly projectLog?: true | undefined;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** Set by Log a decision: the new decision's page says "Decision logged." */
    readonly decisionLogged?: boolean;
  }
}

export const loggedState = { decisionLogged: true } as const;

export function readDecisionReturnSearch(
  search: Record<string, unknown>,
): DecisionReturnSearch {
  const filters = searchFor(readFilters(readDecisionsSearch(search)));
  const projectLog = readBoolean(search["projectLog"]) === true;

  if (projectLog && !PROJECT_KEY_PATTERN.test(filters.project ?? ""))
    return { ...searchFor(readFilters({})), projectLog: undefined };

  return { ...filters, projectLog: projectLog || undefined };
}

/** A direct visit with no log filters has no recorded origin. */
export function decisionLogCrumb(search: DecisionReturnSearch) {
  const { projectLog, project, status, maker, assignedToMe, assigneeId, q } =
    search;

  const filters = { status, maker, assignedToMe, assigneeId, q };

  if (projectLog && project)
    return {
      label: "Decisions",
      ...linkOptions({
        to: "/projects/$projectKey/decisions",
        params: { projectKey: project },
        search: filters,
      }),
    };

  if (project || Object.values(filters).some((value) => value !== undefined))
    return {
      label: "Decisions",
      ...linkOptions({ to: "/decisions", search: { project, ...filters } }),
    };

  return;
}
