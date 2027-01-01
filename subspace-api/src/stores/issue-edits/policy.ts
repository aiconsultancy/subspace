import { issuePlacement } from "../issue-page/ranks";
import { Effect } from "effect";
import { withCrew } from "../../crew";
import { estimatePoints } from "../../estimates";
import type { Member } from "../../identity";
import type { EditIssue } from "../../issue-contract";
import { validatedMentionsWith } from "../../mentions";
import { problem, validationProblem } from "../../problems";
import type { stateTypes } from "../../schema";
import { requireFleetOwnershipWith, requirePrimaryFleetWith } from "../fleet-ownership/policy";
import { readIssueProjectForWriteWith, readProjectForWriteWith } from "../project-access/policy";
import { hasFrontendLabelWith, requireHumanApprovalsWith } from "../human-approvals/policy";
import {
  activePeopleWith,
  isTerminalState,
  planningRefsWith,
  readyForAgentsAfter,
  validateStateWith,
  writeLabelsWith,
} from "../issue-create/policy";
import { replaceIssueRelationsWith } from "../issue-relation-writes/policy";
import { datesForState, refreshTrackerStates, untoldIssues } from "../tracker-refresh/policy";
import type { IssueEditRow, IssueEditStore, TrackerMoveType } from "./contract";

import { requireFleetOfferWith } from "./fleet-offers";
import { requireIssueActive, requireIssueVersion } from "./versioned";

type TrackerMove = { readonly id: string; readonly type: TrackerMoveType };

/** Clears the flag in a write that leaves the issue terminal or archived, and names the change. */
export function clearReadyForAgents(issue: Pick<IssueEditRow, "readyForAgents">, clears: boolean) {
  const cleared = clears && issue.readyForAgents;
  return {
    set: cleared ? { readyForAgents: false } : {},
    fields: cleared ? ["readyForAgents"] : [],
  };
}

function requireIssue(store: Pick<IssueEditStore, "issue">, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issue(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    return issue;
  });
}

/** Whether an edit leaves the issue in a terminal state, including through a duplicate link. */
function terminalAfterEdit(
  store: Pick<IssueEditStore, "stateTypeOf">,
  issue: IssueEditRow,
  next: (typeof stateTypes)[number] | undefined,
  duplicateOf: string | null | undefined,
) {
  return Effect.gen(function* () {
    if (duplicateOf) return true;
    const type = next ?? (yield* store.stateTypeOf(issue.stateId));
    // Removing a duplicate link reopens a duplicate issue in the project's open default state.
    if (type === "duplicate" && duplicateOf === null && !next) return false;
    return type !== undefined && isTerminalState(type);
  });
}

function applyTrackerChildren(
  store: IssueEditStore,
  actor: Member,
  tracker: IssueEditRow,
  assignee: { readonly id: string; readonly agent: boolean } | undefined,
  move: TrackerMove | undefined,
) {
  return Effect.gen(function* () {
    if (!assignee && !move) return;
    const children = yield* store.trackerChildren(tracker.id);
    const namedStates = new Map<string, string>(move ? [[tracker.projectId, move.id]] : []);
    const checkedProjects = new Set([tracker.projectId]);

    for (const { issue, stateType, approvalPolicy } of children) {
      const assign = issue.assigneeId === null ? assignee?.id : undefined;
      let stateId: string | undefined;

      if (assign && !checkedProjects.has(issue.projectId)) {
        yield* requireFleetOwnershipWith(store.fleet, actor, issue.projectId, {
          assigneeId: assign,
        });
        const { project } = yield* readProjectForWriteWith(store, actor, issue.projectId);
        yield* activePeopleWith(store, { assigneeId: assign }, project);
        if (project.archivedAt)
          return yield* Effect.fail(
            validationProblem("trackerChildren", "A child belongs to an archived project."),
          );
        checkedProjects.add(issue.projectId);
      }
      if (move && issue.type === "issue" && !isTerminalState(stateType)) {
        stateId = namedStates.get(issue.projectId);
        if (!stateId) {
          const { project } = yield* readProjectForWriteWith(store, actor, issue.projectId);
          if (project.archivedAt)
            return yield* Effect.fail(
              validationProblem("trackerChildren", "A child belongs to an archived project."),
            );
          const candidates = yield* store.statesOfType(issue.projectId, move.type);
          stateId = candidates.length === 1 ? candidates[0]?.id : undefined;
          if (!stateId)
            return yield* Effect.fail(
              validationProblem(
                "trackerChildren",
                "A child project has no single corresponding workflow state.",
              ),
            );
          namedStates.set(issue.projectId, stateId);
        }
        if (stateId === issue.stateId) stateId = undefined;
      }
      if (!assign && !stateId) continue;
      const handoff = assignee?.agent && stateType === "started" && stateId === undefined;
      if (assign && issue.type !== "tracker" && (issue.readyForAgents || handoff))
        yield* requireHumanApprovalsWith(store.approvals, issue, approvalPolicy);
      yield* store.updateLockedIssue(issue.id, {
        ...(assign && { assigneeId: assign, readyForAgents: false }),
        ...(stateId && move && { stateId, ...datesForState(move.type, issue) }),
        version: issue.version + 1,
      });

      const worker = assign && assignee?.agent && (yield* store.addWorker(issue.id, assign));
      yield* store.recordActivity(actor, issue.id, "issue.changed", {
        ...(worker && { workedBy: assign.toLowerCase() }),
        fields: [
          ...(assign ? ["assigneeId", ...(issue.readyForAgents ? ["readyForAgents"] : [])] : []),
          ...(stateId ? ["stateId"] : []),
        ],
        ...(assign && { previousAssigneeId: issue.assigneeId }),
        ...(stateId && { previousStateId: issue.stateId, stateId }),
      });
    }
  });
}

/**
 * Edits an issue in the caller's write transaction, with its tracker children and derived tracker
 * states. Both backends run the same checks in the same order, so a refusal names the same problem
 * wherever the store lives. The caller reads the returned issue's detail after commit.
 */
export function editIssueWith(
  store: IssueEditStore,
  member: Member,
  reference: string,
  payload: typeof EditIssue.Type,
  fleetOfferId?: string,
) {
  return Effect.gen(function* () {
    const {
      version,
      primaryFleetDispatch,
      labelIds,
      parentId,
      projectPosition,
      subIssuePosition,
      relations,
      assignUnassignedChildren,
      moveOpenChildren,
      ...editable
    } = payload;
    const actor = yield* withCrew(member, payload.relayedCrew);
    const issue = yield* requireIssue(store, reference);
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue);
    yield* requireIssueActive(issue, project);
    yield* requireIssueVersion(issue, version);
    if (
      Object.keys(editable).length === 0 &&
      labelIds === undefined &&
      parentId === undefined &&
      projectPosition === undefined &&
      subIssuePosition === undefined &&
      relations === undefined
    ) {
      return yield* Effect.fail(problem(400, "Supply an issue field to update."));
    }
    if (fleetOfferId) {
      yield* requireFleetOfferWith(store, member, issue, fleetOfferId, editable.assigneeId);
    } else if (primaryFleetDispatch) {
      yield* requirePrimaryFleetWith(store.fleet, member, issue.projectId, issue.version);
    } else {
      yield* requireFleetOwnershipWith(store.fleet, member, issue.projectId, editable);
    }
    const tracker = (editable.type ?? issue.type) === "tracker";
    if (
      tracker &&
      (editable.estimate === undefined ? issue.estimate !== null : editable.estimate !== null)
    ) {
      return yield* Effect.fail(problem(400, "Trackers cannot have an estimate."));
    }
    if (assignUnassignedChildren && (!tracker || !editable.assigneeId)) {
      return yield* Effect.fail(
        problem(400, "Assign the tracker to fill its unassigned children."),
      );
    }
    if (moveOpenChildren && (!tracker || issue.type !== "tracker" || !editable.stateId)) {
      return yield* Effect.fail(problem(400, "Choose a state for this tracker's open children."));
    }
    if (tracker && editable.stateId && !moveOpenChildren) {
      return yield* Effect.fail(
        problem(400, "Tracker state is derived. Confirm moving its open children."),
      );
    }
    const state = editable.stateId
      ? yield* validateStateWith(store, issue.projectId, editable.stateId)
      : undefined;
    if (moveOpenChildren && state !== "backlog" && state !== "unstarted") {
      return yield* Effect.fail(
        problem(400, "Choose a Backlog or Todo state for the open children."),
      );
    }
    const move =
      moveOpenChildren && editable.stateId && (state === "backlog" || state === "unstarted")
        ? { id: editable.stateId, type: state }
        : undefined;
    if (
      editable.estimate != null &&
      editable.estimate !== issue.estimate &&
      !estimatePoints[project.estimateScale].includes(editable.estimate)
    )
      return yield* Effect.fail(problem(400, "Choose an estimate on the project scale."));
    const ready = yield* readyForAgentsAfter(issue, editable, {
      tracker,
      terminal: yield* terminalAfterEdit(store, issue, state, relations?.duplicateOf),
    });
    const assignsAgent = yield* activePeopleWith(store, editable, project);
    const changesAgent = assignsAgent && editable.assigneeId?.toLowerCase() !== issue.assigneeId;
    let addsFrontend = false;
    if (
      labelIds &&
      (project.requireFrontendDesignApproval ||
        project.requiredHumanApprovalTypes.includes("design"))
    ) {
      const before = yield* hasFrontendLabelWith(
        store.approvals,
        yield* store.approvals.issueLabelIds(issue.id),
      );
      const after = yield* hasFrontendLabelWith(store.approvals, labelIds);
      if (before && !after && member.agentRank)
        return yield* Effect.fail(problem(403, "Ask a person to remove the frontend label."));
      addsFrontend = after && !before;
    }
    if (
      (project.requireFrontendDesignApproval || project.requiredHumanApprovalTypes.length) &&
      !tracker
    ) {
      const changesType = issue.type === "tracker" || addsFrontend;
      const stateBefore =
        (state === "started" && editable.stateId !== issue.stateId) ||
        (!state && (changesType || changesAgent))
          ? yield* validateStateWith(store, issue.projectId, issue.stateId)
          : undefined;
      const starts = state === "started" && stateBefore !== undefined && stateBefore !== "started";
      const offers =
        (!issue.readyForAgents && editable.readyForAgents === true) ||
        (issue.readyForAgents && editable.assigneeId) ||
        (changesAgent && (state ?? stateBefore) === "started");
      const enteringScope =
        changesType && (ready.readyForAgents || (state ?? stateBefore) === "started");
      if (starts || offers || enteringScope)
        yield* requireHumanApprovalsWith(store.approvals, issue, project, labelIds);
    }
    yield* planningRefsWith(store, issue.projectId, editable);
    const placement = yield* issuePlacement(store, member, {
      projectId: project.id,
      parentId,
      projectPosition,
      subIssuePosition,
      moving: issue,
    });
    const updated = yield* store.updateIssue(
      issue.id,
      {
        ...editable,
        ...placement,
        ...(tracker && { stateId: undefined }),
        ...(editable.cycleId !== undefined && editable.cycleId !== issue.cycleId
          ? { cycleJoinedAt: editable.cycleId ? new Date() : null }
          : {}),
        ...(!tracker && state ? datesForState(state, issue) : {}),
        readyForAgents: ready.readyForAgents,
        fleetOffer: issue.readyForAgents && ready.readyForAgents ? undefined : null,
        version: version + 1,
      },
      version,
    );
    if (!updated) {
      const current = yield* requireIssue(store, issue.id);
      return yield* Effect.fail(problem(409, "The issue version is stale.", current.version));
    }
    yield* store.media(issue.id, editable.description);
    const labels = yield* writeLabelsWith(store, issue.id, labelIds);
    const related = relations
      ? yield* replaceIssueRelationsWith(
          store.relations,
          member,
          updated,
          relations.add,
          relations.remove,
          relations.duplicateOf,
        )
      : undefined;
    const fields = Object.keys(payload).filter(
      (field) =>
        field !== "version" &&
        field !== "assignUnassignedChildren" &&
        field !== "moveOpenChildren" &&
        !(tracker && field === "stateId"),
    );
    if (move || assignUnassignedChildren) fields.push("children");
    // An assignment that clears the flag records it as changed although the caller did not send it.
    if (ready.changed && !fields.includes("readyForAgents")) fields.push("readyForAgents");
    const worker =
      changesAgent && updated.assigneeId && (yield* store.addWorker(issue.id, updated.assigneeId));
    yield* store.recordActivity(actor, issue.id, "issue.changed", {
      ...(worker && { workedBy: updated.assigneeId }),
      fields,
      ...(placement.parentId !== undefined && {
        parentId: placement.parentId,
        previousParentId: issue.parentId,
      }),
      ...(labels && { labelIds: labels }),
      ...related?.activity,
      ...(issue.assigneeId !== updated.assigneeId ? { previousAssigneeId: issue.assigneeId } : {}),
      mentionUserIds: yield* validatedMentionsWith(
        (ids) => store.mentionPeople(ids),
        editable.description,
        issue.description,
      ),
      ...(issue.stateId !== updated.stateId
        ? { previousStateId: issue.stateId, stateId: updated.stateId }
        : {}),
    });
    yield* applyTrackerChildren(
      store,
      actor,
      updated,
      assignUnassignedChildren && editable.assigneeId
        ? { id: editable.assigneeId, agent: assignsAgent }
        : undefined,
      move,
    );
    // Refresh the ancestors even on ordinary edits so older stale trackers can recover.
    // A non-tracker's own row cannot change during derivation and is already loaded.
    const ancestry = yield* refreshTrackerStates(store.trackers(actor), [
      updated.type === "tracker" ? updated.id : updated.parentId,
      updated.parentId === issue.parentId ? null : issue.parentId,
    ]);
    // Another parent or another place under the same one comes with a new rank.
    const parents = placement.subIssueRank === undefined ? [] : [issue.parentId, updated.parentId];
    yield* store.hintIssues(untoldIssues(ancestry, project.id, parents, related?.otherIds));
    if (
      (issue.type === "tracker" || updated.type === "tracker") &&
      (issue.title !== updated.title || issue.type !== updated.type)
    )
      yield* store.notifyTrackerEvidence(updated);
    return issue.id;
  });
}

/**
 * Archives or unarchives an issue in the caller's write transaction. A supplied version must match
 * before anything changes, and a request that changes nothing writes and records nothing.
 */
export function setIssueArchivedWith(
  store: IssueEditStore,
  member: Member,
  reference: string,
  archive: boolean,
  version?: number,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    yield* readIssueProjectForWriteWith(store, member, issue);
    if (version !== undefined) yield* requireIssueVersion(issue, version);
    if (archive !== Boolean(issue.archivedAt)) {
      const cleared = clearReadyForAgents(issue, archive);
      yield* store.updateLockedIssue(issue.id, {
        archivedAt: archive ? new Date() : null,
        archivedById: archive ? member.id : null,
        ...cleared.set,
        version: issue.version + 1,
      });
      yield* store.recordActivity(
        member,
        issue.id,
        archive ? "issue.archived" : "issue.unarchived",
        cleared.fields.length ? { fields: cleared.fields } : {},
      );
      yield* refreshTrackerStates(store.trackers(member), [issue.id, issue.parentId]);
    }
    return issue.id;
  });
}
