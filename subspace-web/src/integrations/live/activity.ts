import { useEffect } from "react";

import {
  liveProjectKeys,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import { useServices } from "@/app/services-context.ts";

import { changesDecision } from "./decision-actions.ts";
import { useWatchProjects } from "./hooks.ts";
import { changedPart } from "./issue-actions.ts";
import { refreshReads } from "./refresh.ts";

import type { QueryKey } from "@tanstack/react-query";
import type { LiveEvent } from "@/lib/live/live-updates.ts";

/** Whether an event can change a read. `badges`: the stream sends the counts itself. */
type Affects = (event: LiveEvent, badges: boolean) => boolean;

export const affectsInbox: Affects = ({ type }, badges) =>
  !badges &&
  (type === "issueChanged" ||
    type === "decisionChanged" ||
    type === "documentChanged");

/**
 * What an officer reports and asks follows the fleet's issues, their documents
 * and pull requests, and its decisions. The stream sends the count of requests
 * only with a new report.
 */
export const affectsChannelStatuses: Affects = (event) =>
  (event.type === "decisionChanged" && changesDecision(event.action)) ||
  (event.type === "issueChanged" &&
    changedPart(event.change.action) === "issue");

/**
 * Refreshes the reads under `queryKey` after each event that `affects` them.
 * Pass a constant key: a new array subscribes again.
 */
export function useActivityRefresh(queryKey: QueryKey, affects: Affects) {
  const { live, queryClient } = useServices();

  useEffect(
    () =>
      live.subscribe((event) => {
        if (affects(event, live.hasBadges()))
          refreshReads(queryClient, { queryKey });
      }),
    [affects, live, queryClient, queryKey],
  );
}

/** The projects that the stream takes, once the directory has loaded: an archived one would end it. */
function useLiveKeys() {
  const { data: projects = [] } = useProjectDirectory();

  return [...liveProjectKeys(projects)];
}

/** For pages that span all projects; the shared stream runs its normal scope and size checks. */
export function useWatchAllProjects() {
  useWatchProjects(useLiveKeys());
}

/** For what a page shows of other projects, such as an issue's relations or the keys in a text. */
export function useWatchOthers(projectKeys: readonly string[]) {
  useWatchProjects(useLiveKeys().filter((key) => projectKeys.includes(key)));
}
