import { useServices } from "@/app/services-context.ts";
import {
  evidenceEntryAfterSave,
  useIssueEvidence,
} from "@/integrations/issues/evidence-cache.ts";
import { toApiError } from "@/lib/api/errors.ts";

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
      readonly more: boolean;
      readonly refreshFailed: boolean;
      readonly wasRemoved: (entry: IssueEvidence) => boolean;
    };

/**
 * A 404 hides Evidence on older APIs. A 403 discards stale entries and shows
 * Retry, as does any first-load error. Other refresh failures keep the last
 * entries and show a notice. Only ready evidence has a count.
 */
export function useIssueEvidenceState(key: string): IssueEvidenceState {
  const { queryClient } = useServices();
  const { data, error, isRefetchError, refetch } = useIssueEvidence(key);
  const failure = error === null ? null : toApiError(error);

  if (failure?.kind === "notFound") return { status: "unsupported" };

  if (data !== undefined && failure?.kind !== "forbidden")
    return {
      status: "ready",
      entries: data.items,
      more: data.more,
      refreshFailed: isRefetchError,
      wasRemoved: (entry) =>
        evidenceEntryAfterSave(queryClient, key, entry) === null,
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
