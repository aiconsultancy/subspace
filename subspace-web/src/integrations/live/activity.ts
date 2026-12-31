import { useEffect } from "react";

import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { useServices } from "@/app/services-context.ts";

import { changedPart } from "./issue-actions.ts";
import { refreshReads } from "./refresh.ts";

import type { QueryKey } from "@tanstack/react-query";
import type { IssueChangeAction, LiveEvent } from "@/lib/live/live-updates.ts";

/** Whether an event can change a read. `badges`: the stream sends the counts itself. */
type Affects = (event: LiveEvent, badges: boolean) => boolean;

export const affectsDecisions: Affects = ({ type }) =>
  type === "decisionChanged";

export const affectsInbox: Affects = ({ type }, badges) =>
  !badges &&
  (type === "issueChanged" ||
    type === "decisionChanged" ||
    type === "documentChanged");

/** What an officer reports and asks follows the fleet's issues, pull requests and decisions. */
export const affectsChannelStatuses: Affects = (event) =>
  event.type === "decisionChanged" ||
  (event.type === "issueChanged" &&
    changedPart(event.change.action) === "issue");

const requestActions: ReadonlySet<string> = new Set<IssueChangeAction>([
  "issueArchived",
  "issueMoved",
  "issueUnarchived",
  "pullRequestLinked",
  "pullRequestUpdated",
]);

/**
 * What can open or close a request without a new report from its officer. The
 * stream sends the count only with a report.
 */
export const affectsRequestCount: Affects = (event) =>
  event.type === "decisionChanged" ||
  (event.type === "issueChanged" && requestActions.has(event.change.action));

/**
 * Refreshes the reads under `queryKey` after each event that `affects` them
 * and after a reconnection. Pass a constant key: a new array subscribes again.
 */
export function useActivityRefresh(queryKey: QueryKey, affects: Affects) {
  const { live, queryClient } = useServices();

  useEffect(
    () =>
      live.subscribe((event) => {
        if (
          affects(event, live.hasBadges()) ||
          (event.type === "ready" && event.reconnected)
        )
          refreshReads(queryClient, { queryKey });
      }),
    [affects, live, queryClient, queryKey],
  );
}

/** For pages that span all projects; the shared stream runs its normal scope and size checks. */
export function useWatchAllProjects() {
  const { live } = useServices();
  const { data: projects } = useProjectDirectory();

  useEffect(
    () => live.watch(projects?.map((project) => project.key) ?? []),
    [live, projects],
  );
}
