import {
  useIssueEvidence,
  useRemovedEvidenceEntries,
} from "@/integrations/issues/evidence-cache.ts";
import { isEndpointUnavailable, toApiError } from "@/lib/api/errors.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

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
  | { readonly status: "loading" }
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
 * An unsupported route hides Evidence on older APIs. A 403 discards stale entries and shows
 * Retry, as does any first-load error. Other refresh failures keep the last
 * entries and show a notice. Only ready evidence has a count.
 */
export function useIssueEvidenceState(key: string): IssueEvidenceState {
  const { data, error, isRefetchError, refetch } = useIssueEvidence(key);
  const removedEntries = useRemovedEvidenceEntries(key);
  const failure = error === null ? null : toApiError(error);

  if (isEndpointUnavailable(failure)) return { status: "unsupported" };

  if (data !== undefined && failure?.kind !== "forbidden")
    return {
      status: "ready",
      entries: data.items,
      refreshFailed: isRefetchError,
      removedEntries,
    };

  if (failure === null) return { status: "loading" };

  return {
    status: "failed",
    error: failure,
    retry: () => {
      void refetch();
    },
  };
}
