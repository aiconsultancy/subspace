import {
  useIssueEvidence,
  useRemovedEvidenceEntries,
} from "@/integrations/issues/evidence-cache.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

export { useEvidenceItemFocus } from "./use-evidence-item-focus.ts";

export { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

export { useSettleMissingEvidence } from "./use-settle-missing-evidence.ts";

export type {
  EvidenceIssue,
  IssueEvidence,
} from "@/integrations/issues/types.ts";

export type IssueEvidenceEditor =
  | { readonly kind: "new" }
  | {
      readonly kind: "edit";
      readonly entry: IssueEvidence;
      readonly index: number;
      readonly originalId: string;
    };

export type IssueEvidenceState =
  | { readonly status: "unsupported" }
  /** `retrying` follows a failed read. */
  | { readonly status: "loading"; readonly retrying: boolean }
  | {
      readonly status: "failed";
      readonly error: ApiError;
      readonly retry: () => void;
    }
  | {
      readonly status: "ready";
      readonly entries: readonly IssueEvidence[];
      readonly refreshFailed: boolean;
      readonly removedEntries: ReadonlySet<string>;
    };

/**
 * A missing endpoint hides Evidence. A 403 discards stale entries and shows
 * Retry, as does any first-load error. Other refresh failures keep the last
 * entries and show a notice. Only ready evidence has a count.
 */
export function useIssueEvidenceState(key: string): IssueEvidenceState {
  const { data, error, isFetched, isRefetchError, refetch } =
    useIssueEvidence(key);

  const removedEntries = useRemovedEvidenceEntries(key);
  const failure = error === null ? null : toApiError(error);

  if (failure?.kind === "notFound" && failure.problem === null)
    return { status: "unsupported" };

  if (failure?.kind === "issueNotFound")
    return {
      status: "failed",
      error: failure,
      retry: () => {
        void refetch();
      },
    };

  if (data !== undefined && failure?.kind !== "forbidden")
    return {
      status: "ready",
      entries: data.items,
      refreshFailed: isRefetchError,
      removedEntries,
    };

  if (failure === null) return { status: "loading", retrying: isFetched };

  return {
    status: "failed",
    error: failure,
    retry: () => {
      void refetch();
    },
  };
}
