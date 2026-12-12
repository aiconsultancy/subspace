import { useEffect, useRef } from "react";

import { useServices } from "@/app/services-context.ts";
import { evictRemovedEvidenceImages } from "@/integrations/issues/evidence-cache.ts";
import { useIssueEvidence } from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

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
    };

/**
 * A 404 hides Evidence on older APIs. A 403 discards stale entries and shows
 * Retry, as does any first-load error. Other refresh failures keep the last
 * entries and show a notice. Only ready evidence has a count.
 */
export function useIssueEvidenceState(key: string): IssueEvidenceState {
  const services = useServices();
  const { data, error, isRefetchError, refetch } = useIssueEvidence(key);
  const failure = error === null ? null : toApiError(error);

  const previous = useRef<{
    key: string;
    entries: readonly IssueEvidence[];
  } | null>(null);

  useEffect(() => {
    if (previous.current?.key === key && data !== undefined)
      evictRemovedEvidenceImages(services, previous.current.entries, data);

    previous.current = data === undefined ? null : { key, entries: data };
  }, [services, key, data]);

  if (failure?.kind === "notFound") return { status: "unsupported" };

  if (data !== undefined && failure?.kind !== "forbidden")
    return { status: "ready", entries: data, refreshFailed: isRefetchError };

  if (failure === null) return { status: "loading" };

  return {
    status: "failed",
    error: failure,
    retry: () => {
      void refetch();
    },
  };
}
