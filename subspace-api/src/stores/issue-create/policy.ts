import { issuePlacement } from "../issue-page/ranks";
import { Effect } from "effect";
import { withCrew } from "../../crew";
import { estimatePoints } from "../../estimates";
import type { Member } from "../../identity";
import { importSource } from "../../issue-provenance";
import type { NewIssue } from "../../issue-contract";
import { validatedMentionsWith } from "../../mentions";
import { problem } from "../../problems";
import type { issues } from "../../schema";
import { requireFleetOwnershipWith } from "../fleet-ownership/policy";
import { frontendDesignApprovalRequired, hasFrontendLabelWith } from "../human-approvals/policy";
import { replaceIssueRelationsWith } from "../issue-relation-writes/policy";
import { readIssueProjectForWriteWith, readProjectForWriteWith } from "../project-access/policy";
import { datesForState, refreshTrackerStates, untoldIssues } from "../tracker-refresh/policy";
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
 * problem wherever the store lives. The caller loads related issue detail after the commit.
 */
export function createIssueWith(
  store: IssueCreateStore,
  member: Member,
  payload: typeof NewIssue.Type,
  idempotencyKey?: string,
) {
  return Effect.gen(function* () {
    const { isImport, provenance: source, ...fields } = payload;
    const provenance = yield* importSource(member, isImport, source);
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
    } = fields;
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
    const assignsAgent = yield* activePeopleWith(store, editable, project);
    yield* planningRefsWith(store, project.id, editable);
    const placement = yield* issuePlacement(store, member, {
      projectId: project.id,
      parentId,
      projectPosition,
      subIssuePosition,
    });
    const [counter] = yield* store.takeIssueNumber(project.id);
    if (!counter)
      return yield* Effect.fail(problem(409, "The project changed during issue creation."));
    const number = counter.nextIssueNumber - 1;
    const issue = yield* store.insert({
      ...editable,
      ...placement,
      ...datesForState(state),
      readyForAgents: ready.readyForAgents,
      organisationId: member.organisationId,
      projectId: project.id,
      identifier: `${project.key}-${number}`,
      number,
      stateId,
      cycleJoinedAt: editable.cycleId ? new Date() : null,
      createdById: member.id,
      provenance,
      idempotencyKey,
    });
    if (!issue) return yield* Effect.fail(problem(500, "The issue could not be created."));
    yield* store.media(issue.id, editable.description);
    const labels = yield* writeLabelsWith(store, issue.id, labelIds);
    const related = relations
      ? yield* replaceIssueRelationsWith(
          store.relations,
          member,
          issue,
          relations,
          null,
          relations.duplicateOf,
        )
      : undefined;
    const mentionUserIds = yield* validatedMentionsWith(
      (ids) => store.mentionPeople(ids),
      editable.description,
    );
    const worker =
      assignsAgent && issue.assigneeId && (yield* store.addWorker(issue.id, issue.assigneeId));
    yield* store.recordActivity(actor, issue.id, "issue.created", {
      ...(worker && { workedBy: issue.assigneeId }),
      ...(provenance && { imported: true }),
      projectId: project.id,
      ...(placement.parentId && { parentId: placement.parentId }),
      ...(labels?.length && { labelIds: labels }),
      ...related?.activity,
      mentionUserIds: provenance ? [] : mentionUserIds,
      ...(issue.assigneeId && { previousAssigneeId: null }),
    });
    const ancestry = yield* refreshTrackerStates(store.trackers(actor), [issue.id, issue.parentId]);
    yield* store.hintIssues(
      untoldIssues(ancestry, [project.id], [issue.parentId], related?.otherIds),
    );
    return issue.id;
  });
}
