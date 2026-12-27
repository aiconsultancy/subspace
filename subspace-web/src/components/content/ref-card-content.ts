import { formatAge } from "@/lib/format/dates.ts";
import { describeStatus, humanise } from "@/lib/format/statuses.ts";

import { pullRequestState } from "./pull-request-state.ts";

import type {
  RefPerson,
  ResolvedDecision,
  ResolvedDocument,
  ResolvedIssue,
  ResolvedPullRequest,
  ResolvedRef,
} from "@/integrations/refs/types.ts";

/**
 * What a reference card says, by kind: the key line, the badge, the title,
 * an optional line and an optional footer.
 */

export interface RefCardFooter {
  /** Whose avatar shows: a person, null for the empty "Unassigned" box, or none. */
  readonly avatar: RefPerson | null | "none";
  /** The byline, or empty for none. */
  readonly byline: string;
  /** When, as `dateTime` and as text. */
  readonly time: { readonly value: string; readonly text: string };
}

export interface RefCardContent {
  readonly meta: string;
  readonly badge: string;
  readonly title: string;
  readonly line: string | null;
  readonly footer: RefCardFooter | null;
}

function issueLine(issue: ResolvedIssue) {
  if (issue.summary !== null && issue.summary.trim() !== "")
    return issue.summary;

  if (issue.parent !== null)
    return `Sub-issue of ${issue.parent.key}: ${issue.parent.title}`;

  if (issue.tracker !== null)
    return `Tracker: ${issue.tracker.done} of ${issue.tracker.total} sub-issues done`;

  return null;
}

function issueByline(issue: ResolvedIssue) {
  const assignee =
    issue.assignee === null
      ? "Unassigned"
      : `${issue.assignee.name}${issue.assignee.agent ? " · agent" : ""}`;

  return issue.owner === null
    ? assignee
    : `${assignee} · for ${issue.owner.name}`;
}

function issueContent(issue: ResolvedIssue, now: Date): RefCardContent {
  return {
    meta: issue.archived ? `${issue.key} · Archived` : issue.key,
    badge: issue.stateName,
    title: issue.title,
    line: issueLine(issue),
    footer: {
      avatar: issue.assignee,
      byline: issueByline(issue),
      time: { value: issue.activityAt, text: formatAge(issue.activityAt, now) },
    },
  };
}

function decisionContent(
  decision: ResolvedDecision,
  now: Date,
): RefCardContent {
  return {
    meta: decision.key,
    badge: describeStatus("decision", decision.status).label,
    title: decision.title,
    line: null,
    footer: {
      avatar: decision.proposer ?? "none",
      byline:
        decision.proposer === null
          ? ""
          : `Proposed by ${decision.proposer.name}`,
      time: {
        value: decision.decidedOn,
        text: formatAge(decision.decidedOn, now),
      },
    },
  };
}

function documentContent(
  document: ResolvedDocument,
  revision: number | null,
): RefCardContent {
  return {
    meta: document.key,
    badge: `${humanise(document.type)} · revision ${document.revision}`,
    title: document.title,
    line:
      revision !== null && revision < document.revision
        ? `You are looking at a link to revision ${revision}. The latest is revision ${document.revision}.`
        : null,
    footer: null,
  };
}

const reviews = {
  approved: "Approved",
  changesRequested: "Changes requested",
};

function pullRequestContent(
  pull: ResolvedPullRequest,
  now: Date,
): RefCardContent {
  // Null until GitHub sends a review, which says nothing about the pull request.
  const review = pull.review === null ? null : reviews[pull.review];

  return {
    meta: pull.key,
    badge: pullRequestState(pull).label,
    title: pull.title,
    line: `${pull.headBranch} into ${pull.baseBranch}`,
    footer: {
      avatar:
        pull.authorLogin === null
          ? "none"
          : { name: pull.authorLogin, agent: false },
      byline: [pull.authorLogin, review]
        .filter((part) => part !== null)
        .join(" · "),
      time: {
        value: pull.githubUpdatedAt,
        text: formatAge(pull.githubUpdatedAt, now),
      },
    },
  };
}

/** The card for a resolved key; `revision` is the one the text names, if any. */
export function refCardContent(
  target: ResolvedRef,
  revision: number | null,
  now: Date = new Date(),
): RefCardContent {
  switch (target.kind) {
    case "issue": {
      return issueContent(target, now);
    }

    case "decision": {
      return decisionContent(target, now);
    }

    case "document": {
      return documentContent(target, revision);
    }

    case "pullRequest": {
      return pullRequestContent(target, now);
    }
  }
}

/** True when a key resolves to something its tile may show: not a document revision past the latest. */
export function showsAsTile(target: ResolvedRef, revision: number | null) {
  return (
    target.kind !== "document" ||
    revision === null ||
    revision <= target.revision
  );
}
