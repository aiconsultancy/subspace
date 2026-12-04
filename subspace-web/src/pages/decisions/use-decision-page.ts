import { useState } from "react";

import { answeredMeanwhile, outcomeHeading } from "./answering.ts";
import {
  useDecision,
  useDecisionRevisions,
} from "@/integrations/decisions/queries.ts";
import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useServices } from "@/app/services-context.ts";
import { lifecycleIn } from "./filters.ts";
import { useDecisionRefresh } from "./use-decision-refresh.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/**
 * One decision's page state: the decision and its history, the project
 * and what the person may do in it, the polite announcements, and the live
 * and access refreshes. `generation` changes when access changes, so open
 * editors are dropped.
 */
export function useDecisionPage(reference: string) {
  const { auth } = useServices();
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

  // Access changed: drop open editors, clear the page and read it again.
  const { reread, reload } = useDecisionRefresh(
    reference,
    decision.data,
    () => {
      setGeneration((value) => value + 1);
    },
  );

  return {
    decision,
    revisions,
    identity,
    lifecycle,
    project,
    projectsLoaded: directory.data !== undefined,
    viewOnly:
      project !== undefined &&
      accessFor(identity, project.initiativeId)?.canEditWork !== true,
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
    reload,
    signIn: () => {
      auth.noteUnauthorised();
    },
  };
}

export type DecisionPage = ReturnType<typeof useDecisionPage>;
