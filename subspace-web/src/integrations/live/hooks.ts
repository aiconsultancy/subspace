import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";

import { changesDecision } from "./decision-actions.ts";
import { refreshReads } from "./refresh.ts";

import type { QueryFilters } from "@tanstack/react-query";
import type { IssueChange, LiveEvent } from "@/lib/live/live-updates.ts";

export const badgeRecoveryMs = 120_000;

/** Runs `listener` for every event of the live stream. */
function useOnLive(listener: (event: LiveEvent) => void) {
  const { live } = useServices();
  const onEvent = useEffectEvent(listener);

  useEffect(
    () =>
      live.subscribe((event) => {
        onEvent(event);
      }),
    [live],
  );
}

/** `refreshReads` on the app's own queries, for the listeners below. */
export function useRefreshReads() {
  const { queryClient } = useServices();

  return (filters: QueryFilters) => {
    refreshReads(queryClient, filters);
  };
}

/** Reconcile occasionally on a healthy badge stream. Resume the normal interval on failure. */
export function useBadgeInterval(fallback: number) {
  const { live } = useServices();
  const enabled = useSyncExternalStore(live.subscribeStatus, live.hasBadges);

  return enabled ? badgeRecoveryMs : fallback;
}

/** The live connection's status, for the account menu. */
export function useLiveStatus() {
  const { live } = useServices();

  return useSyncExternalStore(live.subscribeStatus, live.getStatus);
}

/** Keeps the events of `projectKeys` coming, for reads that follow them everywhere. */
export function useWatchProjects(projectKeys: readonly string[]) {
  const { live } = useServices();
  const keyList = projectKeys.join(",");

  useEffect(
    () => (keyList === "" ? undefined : live.watch(keyList.split(","))),
    [live, keyList],
  );
}

/**
 * Keeps a page current: watches `projectKeys` on the live stream and calls
 * `refresh` with the change when an issue in one of them changes. When all of
 * it is to be read again, the shell does that. Read with `useRefreshReads`:
 * that merges a burst, and lets a hidden tab wait until it is seen. Pass the
 * keys the page shows; an empty list watches nothing.
 *
 * ```tsx
 * const refreshReads = useRefreshReads();
 *
 * useLiveRefresh([projectKey], () => {
 *   refreshReads({ queryKey: issueKeys.list(projectKey) });
 * });
 * ```
 */
export function useLiveRefresh(
  projectKeys: readonly string[],
  refresh: (change: IssueChange) => void,
) {
  const keys = projectKeys.map((key) => key.toUpperCase()).toSorted();

  useWatchProjects(keys);
  useOnIssueChange((change) => {
    if (keys.includes(change.projectKey.toUpperCase())) refresh(change);
  });
}

/** Runs `listener` with each change to an issue, whatever its project. */
export function useOnIssueChange(listener: (change: IssueChange) => void) {
  useOnLive((event) => {
    if (event.type === "issueChanged") listener(event.change);
  });
}

/**
 * Runs `listener` when the person's access changes (granted, removed, or
 * an administrator changed it here). Identity is already reloaded when it
 * runs.
 */
export function useOnAccessChange(listener: () => void) {
  useOnLive((event) => {
    if (event.type === "accessChanged") listener();
  });
}

/** Holds the live connection open while the calling component is mounted. */
export function useLiveConnection() {
  const { live } = useServices();

  useEffect(() => live.start(), [live]);
}

/** Refresh data derived from decisions on the shared stream; not for a comment on one. */
export function useOnDecisionChange(listener: () => void) {
  useOnLive((event) => {
    if (event.type === "decisionChanged" && changesDecision(event.action))
      listener();
  });
}

type DocumentListener = (documentId: string) => void;

function useDocumentEvents(comments: boolean, listener: DocumentListener) {
  useOnLive((event) => {
    if (
      event.type === "documentChanged" &&
      (event.commentId !== null) === comments
    )
      listener(event.documentId);
  });
}

/** Runs `listener` with the project or initiative document that has a new revision. */
export function useOnDocumentChange(listener: DocumentListener) {
  useDocumentEvents(false, listener);
}

/** As `useOnDocumentChange`, for the comments on a document. */
export function useOnDocumentComment(listener: DocumentListener) {
  useDocumentEvents(true, listener);
}
