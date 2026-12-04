import type { DecisionFilters } from "./types.ts";

/** Query keys for decisions. */
export const decisionKeys = {
  all: ["decisions"] as const,
  lists: ["decisions", "list"] as const,
  list: (filters: DecisionFilters) => ["decisions", "list", filters] as const,
  counts: (filters: Omit<DecisionFilters, "status">) =>
    ["decisions", "counts", filters] as const,
  /** One decision by the reference in the address (an identifier or a UUID), upper-cased. */
  detail: (reference: string) =>
    ["decisions", "detail", reference.toUpperCase()] as const,
  revisions: (decisionId: string) =>
    ["decisions", "revisions", decisionId] as const,
  assignees: (projectKey: string) =>
    ["decisions", "assignees", projectKey.toUpperCase()] as const,
  makers: ["decisions", "makers"] as const,
};
