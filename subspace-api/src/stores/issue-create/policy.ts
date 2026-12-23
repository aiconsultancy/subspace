import { issueRanks } from "../issue-page/ranks";
import { Effect } from "effect";
import { withCrew } from "../../crew";
import { estimatePoints } from "../../estimates";
import type { Member } from "../../identity";
import type { NewIssue } from "../../issue-contract";
import { validatedMentionsWith } from "../../mentions";
import { problem } from "../../problems";
import type { issues } from "../../schema";
import { requireFleetOwnershipWith } from "../fleet-ownership/policy";
import { frontendDesignApprovalRequired, hasFrontendLabelWith } from "../human-approvals/policy";
import { replaceIssueRelationsWith } from "../issue-relation-writes/policy";
import type { ProjectReads } from "../project-access/contract";
import { readIssueProjectForWriteWith, readProjectForWriteWith } from "../project-access/policy";
import { datesForState, refreshTrackerStates } from "../tracker-refresh/policy";
import type { IssueCreateStore } from "./contract";

type IssueRow = typeof issues.$inferSelect;

const terminalStateTypes: ReadonlySet<string> = new Set(["completed", "canceled", "duplicate"]);
export const isTerminalState = (type: string) => terminalStateTypes.has(type);

/**
 * Works out the ready-for-agents flag a write leaves on an issue. Only an unassigned, open issue
 * that is not a tracker may be marked ready. A write that leaves an assignee, a terminal state or
 * a tracker clears the flag in the same write.
 */
export function readyForAgentsAfter(
  current: Pick<IssueRow, "assigneeId" | "readyForAgents"> | null,
  input: { assigneeId?: string | null; readyForAgents?: boolean },
  result: { tracker: boolean; terminal: boolean },
) {
  const assigneeId =
    input.assigneeId === undefined ? (current?.assigneeId ?? null) : input.assigneeId;
  if (input.readyForAgents === true) {
    if (assigneeId !== null)
      return Effect.fail(
        problem(400, "Remove the assignee before marking the issue ready for agents."),
      );
    if (result.tracker)
      return Effect.fail(problem(400, "Trackers cannot be marked ready for agents."));
    if (result.terminal)
      return Effect.fail(problem(400, "Reopen the issue before marking it ready for agents."));
  }
  const readyForAgents =
    assigneeId === null && !result.tracker && !result.terminal
      ? (input.readyForAgents ?? current?.readyForAgents ?? false)
      : false;
  return Effect.succeed({
    readyForAgents,
    changed: current !== null && current.readyForAgents !== readyForAgents,
  });
}

export function activePeopleWith(
  store: Pick<IssueCreateStore, "activeUsers" | "requirePeople">,
  fields: { ownerId?: string | null; assigneeId?: string | null },
  project: { id: string; initiativeId: string | null },
) {
  return Effect.gen(function* () {
    const ownerId = fields.ownerId?.toLowerCase();
    const assigneeId = fields.assigneeId?.toLowerCase();
    const ids = [...new Set([ownerId, assigneeId].filter((id) => id !== undefined))];
    if (!ids.length) return false;
    const valid = yield* store.activeUsers(ids);
    if (valid.length !== ids.length || valid.some((user) => user.id === ownerId && user.agentRank))
      return yield* Effect.fail(
        problem(
          400,
          "Owners must be active humans and assignees must be active organisation members.",
        ),
      );
    yield* store.requirePeople(project, valid);
    return valid.some((user) => user.id === assigneeId && user.agentRank !== null);
  });
}

export function planningRefsWith(
  store: Pick<IssueCreateStore, "milestoneExists" | "cycle">,
  projectId: string,
  fields: { milestoneId?: string | null; cycleId?: string | null },
) {
  return Effect.gen(function* () {
    if (fields.milestoneId && !(yield* store.milestoneExists(projectId, fields.milestoneId)))
      return yield* Effect.fail(problem(400, "The milestone must belong to this project."));
    if (fields.cycleId) {
      const cycle = yield* store.cycle(projectId, fields.cycleId);
      if (!cycle || cycle.state === "closed")
        return yield* Effect.fail(
          problem(400, "Select a current or upcoming cycle from this project."),
        );
    }
  });
}

export function validateStateWith(
  store: Pick<IssueCreateStore, "state">,
  projectId: string,
  stateId: string,
) {
  return Effect.gen(function* () {
    const state = yield* store.state(projectId, stateId);
    if (!state || state.type === "duplicate")
      return yield* Effect.fail(problem(400, "Select a writable state from this project."));
    return state.type;
  });
}

export function linkParentWith(
  store: Pick<IssueCreateStore, "issue" | "blockedParent"> & ProjectReads,
  member: Member,
  reference: string | null | undefined,
  movingId?: string,
) {
  return Effect.gen(function* () {
    if (!reference) return reference;
    const parent = yield* store.issue(reference);
    if (!parent) return yield* Effect.fail(problem(404, "Issue not found."));
    yield* readIssueProjectForWriteWith(store, member, parent);
    if (yield* store.blockedParent(parent.id, movingId)) {
      const detail = "The parent is archived or would create a cycle.";
      return yield* Effect.fail({ ...problem(409, detail), errors: { parentId: [detail] } });
    }
    return parent.id;
  });
}

export function writeLabelsWith(
  store: Pick<IssueCreateStore, "activeLabels" | "replaceLabels">,
  issueId: string,
  values?: readonly string[],
) {
  return Effect.gen(function* () {
    if (values === undefined) return;
    const ids = [...new Set(values)];
    if (ids.length) {
      const present = yield* store.activeLabels(ids);
      if (present.length !== ids.length)
        return yield* Effect.fail(
          problem(400, "Labels must be active and belong to the organisation."),
        );
    }
    yield* store.replaceLabels(issueId, ids);
    return ids.map((id) => id.toLowerCase());
  });
}

/**
 * Creates an issue, or replays the creation its idempotency key names, in the caller's write
 * transaction. Both backends run the same checks in the same order, so a refusal names the same
 * problem wherever the store lives. The caller reads the returned issue's detail in that
 * transaction.
 */
export function createIssueWith(
  store: IssueCreateStore,
  member: Member,
  payload: typeof NewIssue.Type,
  idempotencyKey?: string,
) {
  return Effect.gen(function* () {
    if (idempotencyKey !== undefined) {
      const existing = yield* store.creation(member.id, idempotencyKey);
      if (existing) {
        yield* readIssueProjectForWriteWith(store, member, existing);
        return existing.id;
      }
    }
    const {
      projectId,
      labelIds,
      parentId,
      projectPosition,
      subIssuePosition,
      relations,
      ...editable
    } = payload;
    const actor = yield* withCrew(member, payload.relayedCrew);
    const { project } = yield* readProjectForWriteWith(store, member, projectId);
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before adding issues."));
    yield* requireFleetOwnershipWith(store.fleet, member, project.id, editable);
    const stateId = editable.stateId ?? project.defaultStateId;
    const state = yield* validateStateWith(store, project.id, stateId);
    if (payload.type === "tracker" && (payload.stateId || payload.estimate != null)) {
      return yield* Effect.fail(
        problem(400, "Trackers derive their state and cannot have an estimate."),
      );
    }
    if (
      editable.estimate != null &&
      !estimatePoints[project.estimateScale].includes(editable.estimate)
    )
      return yield* Effect.fail(problem(400, "Choose an estimate on the project scale."));
    const ready = yield* readyForAgentsAfter(null, editable, {
      tracker: payload.type === "tracker",
      terminal: isTerminalState(state) || Boolean(relations?.duplicateOf),
    });
    if (
      project.requireFrontendDesignApproval &&
      payload.type !== "tracker" &&
      (state === "started" || ready.readyForAgents) &&
      (yield* hasFrontendLabelWith(store.frontend, labelIds ?? []))
    )
      return yield* Effect.fail(problem(409, frontendDesignApprovalRequired));
    yield* activePeopleWith(store, editable, project);
    yield* planningRefsWith(store, project.id, editable);
    const parent = yield* linkParentWith(store, member, parentId);
    const [counter] = yield* store.takeIssueNumber(project.id);
    if (!counter)
      return yield* Effect.fail(problem(409, "The project changed during issue creation."));
    const number = counter.nextIssueNumber - 1;
    const issue = yield* store.insert({
      ...editable,
      ...(yield* issueRanks(store, member, project.id, parent, projectPosition, subIssuePosition)),
      ...datesForState(state),
      readyForAgents: ready.readyForAgents,
      organisationId: member.organisationId,
      projectId: project.id,
      identifier: `${project.key}-${number}`,
      number,
      stateId,
      parentId: parent,
      cycleJoinedAt: editable.cycleId ? new Date() : null,
      createdById: member.id,
      idempotencyKey,
    });
    if (!issue) return yield* Effect.fail(problem(500, "The issue could not be created."));
    yield* store.media(issue.id, editable.description);
    const labels = yield* writeLabelsWith(store, issue.id, labelIds);
    const relationActivity = relations
      ? yield* replaceIssueRelationsWith(
          store.relations,
          member,
          issue,
          relations,
          null,
          relations.duplicateOf,
        )
      : {};
    const mentionUserIds = yield* validatedMentionsWith(
      (ids) => store.mentionPeople(ids),
      editable.description,
    );
    yield* store.recordActivity(actor, issue.id, "issue.created", {
      projectId: project.id,
      ...(parent && { parentId: parent }),
      ...(labels?.length && { labelIds: labels }),
      ...relationActivity,
      mentionUserIds,
      ...(issue.assigneeId && { previousAssigneeId: null }),
    });
    yield* refreshTrackerStates(store.trackers(actor), [issue.id, issue.parentId]);
    return issue.id;
  });
}
