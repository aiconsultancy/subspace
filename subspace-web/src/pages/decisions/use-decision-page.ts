import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { canChangeWork } from "./access.ts";
import { answeredMeanwhile, outcomeHeading } from "./answering.ts";
import {
  decisionKeys,
  decisionQuery,
  projectByKey,
  useDecision,
  useDecisionRevisions,
  useIdentity,
  useLiveRefresh,
  useOnAccessChange,
  useProjectDirectory,
  useServices,
} from "./data.ts";
import { lifecycleIn } from "./filters.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/**
 * One decision's page state: the decision and its history, the project
 * and what the person may do in it, the polite announcements, and the live
 * and access refreshes. `generation` changes when access changes, so open
 * editors are dropped.
 */
export function useDecisionPage(reference: string) {
  const { api, auth } = useServices();
  const queryClient = useQueryClient();
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const decision = useDecision(reference);
  const revisions = useDecisionRevisions(decision.data?.id);
  const [announcement, setAnnouncement] = useState("");
  const [generation, setGeneration] = useState(0);
  const [ownHeading, setOwnHeading] = useState<string | null>(null);
  const [focusOutcome, setFocusOutcome] = useState(false);

  const lifecycle = lifecycleIn(identity.me.features);
  const projectKey = decision.data?.projectKey;

  const project =
    projectKey === undefined
      ? undefined
      : projectByKey(directory.data ?? [], projectKey);

  const refreshHistory = async (id: string | undefined) => {
    if (id !== undefined)
      await queryClient.invalidateQueries({
        queryKey: decisionKeys.revisions(id),
      });
  };

  /** Reads the decision again, keeping it on screen; the latest, or null if gone. */
  const reread = async () => {
    try {
      const latest = await queryClient.query({
        ...decisionQuery(api, reference),
        staleTime: 0,
      });

      await refreshHistory(latest.id);

      return latest;
    } catch {
      return null;
    }
  };

  // A reconnection may have missed changes; a linked issue's change may rename it.
  useLiveRefresh(projectKey === undefined ? [] : [projectKey], (change) => {
    const linked =
      change === null ||
      decision.data?.issues.items.some((issue) => issue.id === change.issueId);

    if (linked !== true) return;

    void queryClient.invalidateQueries({
      queryKey: decisionKeys.detail(reference),
    });
    void refreshHistory(decision.data?.id);
  });

  // Access changed: drop open editors, clear the page and read it again.
  useOnAccessChange(() => {
    setGeneration((value) => value + 1);
    void queryClient.resetQueries({ queryKey: decisionKeys.all });
  });

  return {
    decision,
    revisions,
    identity,
    lifecycle,
    project,
    projectsLoaded: directory.data !== undefined,
    viewOnly: project !== undefined && !canChangeWork(identity, project),
    announcement,
    announce: setAnnouncement,
    /** The person's own outcome, just after answering or withdrawing here. */
    ownHeading,
    /** The Outcome heading takes focus once it shows. */
    focusOutcome,
    /** Answered or withdrawn here: the outcome takes focus and is announced. */
    finish: (saved: DecisionDetail) => {
      const heading = outcomeHeading(saved);

      setOwnHeading(heading);
      setFocusOutcome(true);
      setAnnouncement(heading);
    },
    answeredMeanwhile: () => {
      setFocusOutcome(true);
      setAnnouncement(answeredMeanwhile);
    },
    generation,
    reread,
    /** The decision is gone, or access to it: read it again from scratch. */
    reload: () => {
      void queryClient.resetQueries({
        queryKey: decisionKeys.detail(reference),
      });
    },
    signIn: () => {
      auth.noteUnauthorised();
    },
  };
}

export type DecisionPage = ReturnType<typeof useDecisionPage>;
