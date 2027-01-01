import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";

import { changesDecision } from "./decision-actions.ts";
import { refreshReads } from "./refresh.ts";

import type { QueryFilters } from "@tanstack/react-query";
import type { IssueChange } from "@/lib/live/live-updates.ts";

export const badgeRecoveryMs = 120_000;

/** Reads the matching queries again, as `refreshReads` does. */
type Refresh = (filters: QueryFilters) => void;

function useRefresh(): Refresh {
  const { queryClient } = useServices();

  return (filters) => {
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
 * `refresh` with the change when an issue in one of them changes, or with
 * null after a reconnection that lost events. Pass the keys
 * the page shows; an empty list watches nothing.
 *
 * ```tsx
 * useLiveRefresh([projectKey], (_change, refreshReads) => {
 *   refreshReads({ queryKey: issueKeys.list(projectKey) });
 * });
 * ```
 */
export function useLiveRefresh(
  projectKeys: readonly string[],
  refresh: (change: IssueChange | null, refreshReads: Refresh) => void,
) {
  const { live } = useServices();
  const reads = useRefresh();

  const onRefresh = useEffectEvent((change: IssueChange | null) => {
    refresh(change, reads);
  });

  const keyList = projectKeys
    .map((key) => key.toUpperCase())
    .toSorted()
    .join(",");

  useEffect(() => {
    const keys = keyList === "" ? [] : keyList.split(",");
    const unwatch = live.watch(keys);

    const unsubscribe = live.subscribe((event) => {
      if (
        event.type === "issueChanged" &&
        keys.includes(event.change.projectKey.toUpperCase())
      )
        onRefresh(event.change);
      else if (event.type === "ready" && event.reconnected) onRefresh(null);
    });

    return () => {
      unsubscribe();
      unwatch();
    };
  }, [live, keyList]);
}

/**
 * Runs `listener` when the person's access changes (granted, removed, or
 * an administrator changed it here). Identity is already reloaded when it
 * runs.
 */
export function useOnAccessChange(listener: () => void) {
  const { live } = useServices();
  const onChange = useEffectEvent(listener);

  useEffect(
    () =>
      live.subscribe((event) => {
        if (event.type === "accessChanged") onChange();
      }),
    [live],
  );
}

/**
 * Runs `listener` when a list of initiatives, fleets or people may be out of
 * date: one changed for somebody who sees them all, or events were lost.
 */
export function useOnDirectoryChange(
  listener: (refreshReads: Refresh) => void,
) {
  const { live } = useServices();
  const reads = useRefresh();

  const onChange = useEffectEvent(() => {
    listener(reads);
  });

  useEffect(
    () =>
      live.subscribe((event) => {
        if (
          event.type === "directoryChanged" ||
          (event.type === "ready" && event.reconnected)
        )
          onChange();
      }),
    [live],
  );
}

/** Holds the live connection open while the calling component is mounted. */
export function useLiveConnection() {
  const { live } = useServices();

  useEffect(() => live.start(), [live]);
}

/** Refresh data derived from decisions on the shared stream; not for a comment on one. */
export function useOnDecisionChange(listener: (refreshReads: Refresh) => void) {
  const { live } = useServices();
  const reads = useRefresh();

  const onChange = useEffectEvent(() => {
    listener(reads);
  });

  useEffect(
    () =>
      live.subscribe((event) => {
        if (event.type === "decisionChanged" && changesDecision(event.action))
          onChange();
      }),
    [live],
  );
}

type DocumentListener = (
  documentId: string | null,
  refreshReads: Refresh,
) => void;

function useDocumentEvents(comments: boolean, listener: DocumentListener) {
  const { live } = useServices();
  const reads = useRefresh();

  const onChange = useEffectEvent((documentId: string | null) => {
    listener(documentId, reads);
  });

  useEffect(
    () =>
      live.subscribe((event) => {
        if (event.type === "documentChanged") {
          if ((event.commentId !== null) === comments)
            onChange(event.documentId);
        } else if (event.type === "ready" && event.reconnected) onChange(null);
      }),
    [live, comments],
  );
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
