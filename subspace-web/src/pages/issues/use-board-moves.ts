import { useRef, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useMoveIssue } from "@/integrations/issues/mutations.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { canMoveTo } from "./board.ts";

import type {
  IssueDetail,
  IssueSummary,
  StateSummary,
} from "@/integrations/issues/types.ts";

export interface MoveNotice {
  /** A conflict and a lost answer are warnings; a refusal or failure is an error. */
  readonly tone: "warning" | "error";
  readonly title: "Moved" | "Not moved";
  readonly text: string;
}

/**
 * Who made the issue's newest change, as the API names them: only when its
 * latest activity is a change to the issue itself (`issue.*`), as a later
 * comment or to-do would name someone else.
 */
function changedBy(
  activity: IssueDetail["lastActivity"] | undefined,
  myId: string,
) {
  if (!activity?.kind.startsWith("issue.")) return null;

  const { actor } = activity;

  if (actor.type === "integration") return actor.label;

  return actor.userId === myId ? "You" : actor.person.displayName;
}

/** The notice after a 409: who changed the issue (when known), and where it is now. */
export function conflictText(
  key: string,
  current: Pick<IssueDetail, "state" | "lastActivity"> | null,
  myId: string,
) {
  const who = changedBy(current?.lastActivity, myId);
  const where = current ? ` It is in ${current.state.name} now.` : "";

  return who === null || who === "You"
    ? `${key} changed before your move, so it was not moved.${where} Check it, then move it again.`
    : `${who} changed ${key} before your move, so it was not moved.${where} Check it, then move it again.`;
}

/**
 * Moves board cards between states. The card moves at once and goes back
 * if the write fails. A 409 reads the issue again and says who changed it
 * and where it is; a refusal shows the API's words. Screen readers hear
 * each move, and each failure through its notice. A card does not move
 * again until its write settles: a second move would send the version the
 * first one replaces.
 */
export function useBoardMoves() {
  const { api, queryClient } = useServices();
  const { me } = useIdentity();
  const mutation = useMoveIssue();
  const [notice, setNotice] = useState<MoveNotice | null>(null);
  const [announcement, setAnnouncement] = useState("");
  /* The cards with a write in flight: the ref refuses a second move at
     once, and the state renders them busy. */
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  function setInFlight(id: string, flying: boolean) {
    if (flying) inFlight.current.add(id);
    else inFlight.current.delete(id);

    setPending(new Set(inFlight.current));
  }

  /** The issue as it is now, or null when it cannot be read. */
  async function readIssue(key: string) {
    try {
      return await queryClient.query(issueQuery(api, key));
    } catch {
      return null;
    }
  }

  async function move(issue: IssueSummary, state: StateSummary) {
    setInFlight(issue.id, true);
    await write(issue, state);
    setInFlight(issue.id, false);
  }

  /** Sends the move and reports how it went; never throws. */
  async function write(issue: IssueSummary, state: StateSummary) {
    setNotice(null);
    setAnnouncement(`Moving ${issue.identifier} to ${state.name}.`);

    try {
      await mutation.mutateAsync({ issue, state });
      setAnnouncement(`${issue.identifier} moved to ${state.name}.`);
    } catch (error) {
      const problem = toApiError(error);

      // The notice below is an alert, so it is heard without this.
      setAnnouncement("");

      if (problem.kind === "versionConflict") {
        const current = await readIssue(issue.identifier);

        setNotice({
          tone: "warning",
          title: "Not moved",
          text: conflictText(issue.identifier, current, me.userId),
        });
      } else if (problem.kind === "savedNotRead") {
        setNotice({
          tone: "warning",
          title: "Moved",
          text: writeProblem(problem, "issue"),
        });
      } else {
        setNotice({
          tone: "error",
          title: "Not moved",
          text: `${issue.identifier} was not moved. ${writeProblem(problem, "issue")}`,
        });
      }
    }
  }

  return {
    /** Moves the card; a move the board does not allow is ignored. */
    handleMove: (issue: IssueSummary, state: StateSummary) => {
      if (canMoveTo(issue, state) && !inFlight.current.has(issue.id))
        void move(issue, state);
    },
    /** The cards whose move has not settled yet. */
    pending,
    notice,
    announcement,
    handleDismiss: () => {
      setNotice(null);
    },
  };
}
