import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";

import { changesDecision } from "./decision-actions.ts";
import { refreshReads } from "./refresh.ts";

import type { QueryFilters } from "@tanstack/react-query";
import type { IssueChange, LiveEvent } from "@/lib/live/live-updates.ts";

export const badgeRecoveryMs = 120_000;

const readsEverything = (event: LiveEvent) =>
  event.type === "ready" && event.reconnected;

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
 * `refresh` with the change when an issue in one of them changes, or with null
 * when all of it is to be read again: the stream lost events, or 15 minutes
 * have passed. Read with `useRefreshReads`: that merges a burst, and lets a
 * hidden tab wait until it is seen. Pass the keys the page shows; an empty list
 * watches nothing.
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
  refresh: (change: IssueChange | null) => void,
) {
  const keys = projectKeys.map((key) => key.toUpperCase()).toSorted();

  useWatchProjects(keys);
  useOnLive((event) => {
    if (
      event.type === "issueChanged" &&
      keys.includes(event.change.projectKey.toUpperCase())
    )
      refresh(event.change);
    else if (readsEverything(event)) refresh(null);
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

/**
 * Runs `listener` when a list of fleets or people may be out of date: one
 * changed for somebody who sees them all, or everything is read again.
 */
export function useOnDirectoryChange(listener: () => void) {
  useOnLive((event) => {
    if (event.type === "directoryChanged" || readsEverything(event)) listener();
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

type DocumentListener = (documentId: string | null) => void;

function useDocumentEvents(comments: boolean, listener: DocumentListener) {
  useOnLive((event) => {
    if (event.type === "documentChanged") {
      if ((event.commentId !== null) === comments) listener(event.documentId);
    } else if (readsEverything(event)) listener(null);
  });
}

/**
 * Runs `listener` with the project or initiative document that has a new
 * revision, or with null when that is unknown: after a reconnection changes
 * may have been missed.
 */
export function useOnDocumentChange(listener: DocumentListener) {
  useDocumentEvents(false, listener);
}

/** As `useOnDocumentChange`, for the comments on a document. */
export function useOnDocumentComment(listener: DocumentListener) {
  useDocumentEvents(true, listener);
}
