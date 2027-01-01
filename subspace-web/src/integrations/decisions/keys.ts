import { decisionReads } from "./read-keys.ts";

import type { DecisionFilters } from "./types.ts";

/** Query keys for decisions. */
export const decisionKeys = {
  all: ["decisions"] as const,
  lists: ["decisions", "list"] as const,
  list: (filters: DecisionFilters) => ["decisions", "list", filters] as const,
  allCounts: ["decisions", "counts"] as const,
  counts: (filters: Omit<DecisionFilters, "status">) =>
    ["decisions", "counts", filters] as const,
  details: decisionReads,
  /** One decision by the reference in the address (an identifier or a UUID), upper-cased. */
  detail: (reference: string) =>
    [...decisionReads, reference.toUpperCase()] as const,
  revisions: (decisionId: string) =>
    ["decisions", "revisions", decisionId] as const,
  comments: (decisionId: string) =>
    ["decisions", "comments", decisionId] as const,
};
