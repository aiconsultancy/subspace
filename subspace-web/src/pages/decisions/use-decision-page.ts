import {
  useListReturn,
  useRecordListReturn,
} from "@/components/patterns/use-list-return.ts";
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
import { accessForProject } from "@/integrations/issues/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { useDecisionRefresh } from "./use-decision-refresh.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/**
 * One decision's page state: the decision and its history, the project
 * and what the person may do in it, the polite announcements, and the live
 * and access refreshes. `generation` changes when access changes, so open
 * editors are dropped.
 */
export function useDecisionPage(reference: string) {
  const origin = useListReturn();
  useRecordListReturn("/_shell/decisions/$decisionId", origin);
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const decision = useDecision(reference);
  // Gone after a 403 or 404, even when an older copy is cached.
  const record = unlessGone(decision.data, decision.error);
  const revisions = useDecisionRevisions(record?.id);
  const [announcement, setAnnouncement] = useState("");
  const [generation, setGeneration] = useState(0);

  const [own, setOwn] = useState<{ version: number; heading: string } | null>(
    null,
  );

  const [focusOutcome, setFocusOutcome] = useState(false);

  const projectKey = record?.projectKey;

  const project =
    projectKey === undefined
      ? undefined
      : projectByKey(directory.data ?? [], projectKey);

  // Access changed: drop open editors, clear the page and read it again.
  const { reread, reload } = useDecisionRefresh(reference, record, () => {
    setGeneration((value) => value + 1);
  });

  return {
    origin,
    decision,
    /** The decision to show: undefined while it loads or once it is gone. */
    record,
    revisions,
    identity,
    project,
    projectsLoaded: directory.data !== undefined,
    viewOnly:
      project !== undefined &&
      accessForProject(identity, project)?.canEditWork !== true,
    announcement,
    announce: setAnnouncement,
    /** The person's own outcome, just after answering or withdrawing here. */
    ownHeading: own && own.version === record?.version ? own.heading : null,
    /** The Outcome heading takes focus once it shows. */
    focusOutcome,
    /** Answered or withdrawn here: the outcome takes focus and is announced. */
    finish: (saved: DecisionDetail) => {
      const heading = outcomeHeading(saved);

      setOwn(
        saved.status === "proposed"
          ? null
          : { heading, version: saved.version },
      );
      setFocusOutcome(saved.status !== "proposed");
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
  };
}

export type DecisionPage = ReturnType<typeof useDecisionPage>;
