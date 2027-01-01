import { Effect } from "effect";
import { nearestEstimate } from "../../estimates";
import type { Member } from "../../identity";
import { clearReadyForAgents, isTerminalState } from "../../issues";
import { problem } from "../../problems";
import { projectDto } from "../../projects";
import { stateTypes } from "../../schema";
import { issueActivityInput } from "../issue-activity/activity";
import { readProjectForWriteWith, readProjectWith } from "../project-access/policy";
import { datesForState } from "../tracker-refresh/policy";
import type { EstimateScale, StateType, WorkflowReads, WorkflowStore } from "./contract";

export type WorkflowStateDraft = {
  readonly id?: string | null | undefined;
  readonly name: string;
  readonly type: StateType;
  readonly isDefault: boolean;
};

export type ReplaceWorkflowInput = {
  readonly version: number;
  readonly states: readonly WorkflowStateDraft[];
};

export type DeleteStateInput = {
  readonly version: number;
  readonly replacementStateId?: string | undefined;
};

export type EstimateScaleInput = { readonly version: number; readonly scale: EstimateScale };

/** Run inside the caller's write lock, so the project and its issues do not change under it. */
function writableProject(store: WorkflowStore, member: Member, reference: string, version: number) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    const joined = yield* readProjectForWriteWith(store, member, reference);
    const { project, actor } = joined;
    if (actor.agentRank || (actor.role !== "admin" && actor.id !== project.leadId))
      return yield* Effect.fail(
        problem(403, "Workflow and estimates require the human project lead or an administrator."),
      );
    if (project.archivedAt || project.version !== version)
      return yield* Effect.fail(
        problem(409, "The project is archived or its version is stale.", project.version),
      );
    return joined;
  });
}

function workflowAudit(
  store: Pick<WorkflowStore, "audit">,
  member: Member,
  projectId: string,
  action: string,
  changes: Record<string, unknown>,
) {
  return store.audit(member, {
    action,
    entityType: "IssueWorkflow",
    entityId: projectId,
    projectId,
    summary: "Changed project workflow settings.",
    changes,
  });
}

function refreshProjectTrackers(
  store: WorkflowStore,
  member: Member,
  projectId: string,
  affectedParents: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const ids = yield* store.trackerIds(member.organisationId, projectId);
    yield* store.refreshTrackers(member, [...ids, ...affectedParents]);
  });
}

/**
 * Run inside the caller's write lock. The states, project and tracker derivations commit together
 * with their audit, and an unchanged workflow writes nothing.
 */
export function replaceWorkflowWith(
  store: WorkflowStore,
  member: Member,
  reference: string,
  input: ReplaceWorkflowInput,
) {
  return Effect.gen(function* () {
    const { project, lead, actor, policy } = yield* writableProject(
      store,
      member,
      reference,
      input.version,
    );
    const organisationId = member.organisationId;
    const old = yield* store.stateRows(organisationId, project.id);
    const known = new Map(old.map((state) => [state.id, state]));
    const ids = input.states.flatMap(({ id }) => (id ? [id] : []));
    const names = new Set(input.states.map(({ name }) => name.toLowerCase()));
    const defaults = input.states.filter(({ isDefault }) => isDefault);
    if (
      new Set(ids).size !== old.length ||
      ids.length !== old.length ||
      names.size !== input.states.length ||
      input.states.some((draft) => draft.id && known.get(draft.id)?.type !== draft.type) ||
      defaults.length !== 1 ||
      !["triage", "backlog", "unstarted"].includes(defaults[0]!.type) ||
      stateTypes.some((type) => !input.states.some((draft) => draft.type === type))
    ) {
      return yield* Effect.fail(
        problem(
          400,
          "Retain every existing state and its type, use unique names and choose one open default.",
        ),
      );
    }
    const positions = new Map<string, number>();
    const nextStates = input.states.map((draft) => {
      const position = positions.get(draft.type) ?? 0;
      positions.set(draft.type, position + 1);
      return { ...draft, id: draft.id ?? crypto.randomUUID(), position };
    });
    if (
      nextStates.every((row) => {
        const before = known.get(row.id);
        return (
          before &&
          before.position === row.position &&
          before.name === row.name &&
          before.isDefault === row.isDefault
        );
      })
    )
      return projectDto(project, lead, policy, actor);
    yield* store.vacateStatePositions(organisationId, project.id);
    for (const { id, name, type, isDefault, position } of nextStates) {
      if (known.has(id))
        yield* store.updateState(organisationId, project.id, id, {
          name,
          type,
          isDefault,
          position,
        });
      else
        yield* store.insertState(organisationId, project.id, {
          id,
          name,
          type,
          isDefault,
          position,
        });
    }
    const saved = yield* store.updateProject(organisationId, project.id, {
      defaultStateId: nextStates.find(({ isDefault }) => isDefault)!.id,
      version: project.version + 1,
    });
    yield* refreshProjectTrackers(store, member, project.id);
    yield* workflowAudit(store, member, project.id, "issueWorkflowReplaced", {
      states: nextStates.length,
    });
    return projectDto(saved!, lead, policy, actor);
  });
}

/**
 * Run inside the caller's write lock. Each issue in the removed state moves to its replacement,
 * with activity and any approval the move needs, before the state is removed and the trackers
 * are refreshed. A refusal anywhere leaves the whole transaction unwritten.
 */
export function deleteStateWith(
  store: WorkflowStore,
  member: Member,
  reference: string,
  stateId: string,
  input: DeleteStateInput,
) {
  return Effect.gen(function* () {
    const { project, lead, actor, policy } = yield* writableProject(
      store,
      member,
      reference,
      input.version,
    );
    const organisationId = member.organisationId;
    const rows = yield* store.stateRows(organisationId, project.id, "position");
    const state = rows.find(({ id }) => id === stateId);
    if (!state) return yield* Effect.fail(problem(404, "Workflow state not found."));
    const siblings = rows.filter(({ type, id }) => type === state.type && id !== stateId);
    if (project.defaultStateId === stateId || !siblings.length)
      return yield* Effect.fail(
        problem(400, "Keep the default state and at least one state of each type."),
      );
    const replacement = rows.find(({ id }) => id === input.replacementStateId && id !== stateId);
    if (input.replacementStateId && !replacement)
      return yield* Effect.fail(problem(400, "Choose a replacement state from this project."));
    const affected = yield* store.issuesInState(organisationId, project.id, stateId);
    if (affected.length && !replacement)
      return yield* Effect.fail(
        problem(409, "Choose a replacement for the issues using this state."),
      );
    const affectedParents = new Set<string>();
    for (const issue of affected) {
      const next =
        issue.type === "tracker" && replacement!.type !== state.type ? siblings[0]! : replacement!;
      if (issue.type !== "tracker" && state.type !== "started" && next.type === "started")
        yield* store.requireApprovals(member, issue, project);
      if (issue.parentId && next.type !== state.type) affectedParents.add(issue.parentId);
      const cleared = clearReadyForAgents(issue, isTerminalState(next.type));
      yield* store.changeIssueState(organisationId, project.id, issue.id, {
        ...datesForState(next.type, issue),
        ...cleared.set,
        stateId: next.id,
        version: issue.version + 1,
      });
      yield* store.recordActivity(
        issueActivityInput(member, issue.id, "issue.changed", {
          ...(cleared.fields.length ? { fields: ["stateId", ...cleared.fields] } : {}),
          previousStateId: stateId,
          stateId: next.id,
        }),
      );
    }
    yield* store.removeState(organisationId, project.id, state.id);
    for (const [position, sibling] of siblings.entries()) {
      if (position !== sibling.position)
        yield* store.updateState(organisationId, project.id, sibling.id, { position });
    }
    const saved = yield* store.updateProject(organisationId, project.id, {
      version: project.version + 1,
    });
    // A child's parent chain can extend outside the project whose workflow changed.
    yield* refreshProjectTrackers(store, member, project.id, [...affectedParents]);
    yield* workflowAudit(store, member, project.id, "issueWorkflowStateDeleted", {
      stateId,
      replacementStateId: replacement?.id,
    });
    return projectDto(saved!, lead, policy, actor);
  });
}

export function previewEstimatesWith(
  store: WorkflowReads,
  member: Member,
  reference: string,
  scale: EstimateScale,
) {
  return Effect.gen(function* () {
    const { project } = yield* readProjectWith(store, member, reference);
    const rows = yield* store.estimatedIssues(member.organisationId, project.id);
    const counts = new Map<number, number>();
    for (const { estimate } of rows) counts.set(estimate!, (counts.get(estimate!) ?? 0) + 1);
    const mappings = [...counts]
      .sort(([a], [b]) => a - b)
      .flatMap(([from, issues]) => {
        const to = nearestEstimate(from, scale);
        return to === undefined || to === from ? [] : [{ from, to, issues }];
      });
    return { scale, issuesWithEstimate: rows.length, mappings };
  });
}

/**
 * Run inside the caller's write lock. Issues move to their nearest point on the new scale, each
 * with its own activity, before the scale and project version commit with their audit.
 */
export function changeEstimateScaleWith(
  store: WorkflowStore,
  member: Member,
  reference: string,
  input: EstimateScaleInput,
) {
  return Effect.gen(function* () {
    const { project, lead, actor, policy } = yield* writableProject(
      store,
      member,
      reference,
      input.version,
    );
    const organisationId = member.organisationId;
    let issuesMapped = 0;
    if (project.estimateScale === input.scale)
      return { project: projectDto(project, lead, policy, actor), changes: { issuesMapped } };
    if (input.scale !== "notUsed") {
      const rows = yield* store.estimatedIssues(organisationId, project.id);
      for (const issue of rows) {
        const estimate = nearestEstimate(issue.estimate!, input.scale)!;
        if (estimate === issue.estimate) continue;
        yield* store.setIssueEstimate(organisationId, project.id, issue.id, estimate);
        yield* store.recordActivity(
          issueActivityInput(member, issue.id, "issue.changed", {
            fields: ["estimate"],
            previous: issue.estimate,
            estimate,
          }),
        );
        issuesMapped++;
      }
    }
    const saved = yield* store.updateProject(organisationId, project.id, {
      estimateScale: input.scale,
      version: project.version + 1,
    });
    yield* workflowAudit(store, member, project.id, "issueEstimateScaleUpdated", {
      scale: input.scale,
      issuesMapped,
    });
    return { project: projectDto(saved!, lead, policy, actor), changes: { issuesMapped } };
  });
}
