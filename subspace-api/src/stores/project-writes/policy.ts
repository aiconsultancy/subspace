import type { HumanApprovalRules } from "../../human-approval-rules";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import {
  projectDto,
  type ProjectAssignment,
  type ProjectInput,
  type ProjectUpdate,
} from "../../projects";
import { stateTypes } from "../../schema";
import { issueActivityInput } from "../issue-activity/activity";
import type {
  InitiativeRow,
  ProjectChanges,
  ProjectStateInsert,
  ProjectWriteStore,
} from "./contract";

export type ProjectEdit = {
  readonly version?: number;
  readonly archived?: boolean;
  readonly fields?: typeof ProjectUpdate.Type;
};

const stateNames = {
  triage: "Triage",
  backlog: "Backlog",
  unstarted: "Todo",
  started: "In progress",
  completed: "Done",
  canceled: "Cancelled",
  duplicate: "Duplicate",
};

function defaultStates(
  organisationId: string,
  projectId: string,
  defaultStateId: string,
): ProjectStateInsert[] {
  return stateTypes.map((type) => ({
    ...(type === "backlog" ? { id: defaultStateId } : {}),
    organisationId,
    projectId,
    name: stateNames[type],
    type,
    position: 0,
    isDefault: type === "backlog",
  }));
}

function projectView(store: Pick<ProjectWriteStore, "readProject">, member: Member, id: string) {
  return Effect.map(store.readProject(member, id), ({ project, lead, policy }) =>
    projectDto(project, lead, policy, member),
  );
}

export function validateProjectInitiativeWith(
  store: Pick<ProjectWriteStore, "initiative">,
  member: Member,
  id: string | null,
) {
  return Effect.gen(function* () {
    if (member.agentRank)
      return yield* Effect.fail(problem(403, "Project initiative changes require a human member."));
    if (!id) return;
    const initiative: InitiativeRow | undefined = yield* store.initiative(
      member.organisationId,
      id,
    );
    if (!initiative || initiative.archived || !["active", "planned"].includes(initiative.status))
      return yield* Effect.fail(problem(400, "Select an active or planned initiative."));
  });
}

export function createProjectWith(
  store: ProjectWriteStore,
  member: Member,
  payload: typeof ProjectInput.Type,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    yield* store.requireScopedAdmin(member);
    if (payload.initiativeId !== undefined)
      yield* validateProjectInitiativeWith(store, member, payload.initiativeId);
    const leadId = payload.leadId ?? member.id;
    const lead = yield* store.activeLead(member.organisationId, leadId);
    if (!lead) return yield* Effect.fail(problem(400, "Project lead must be an active member."));
    if (payload.startDate && payload.targetDate && payload.startDate > payload.targetDate) {
      return yield* Effect.fail(
        problem(400, "The project target date must be on or after its start date."),
      );
    }
    const defaultStateId = crypto.randomUUID();
    const { requiredHumanApprovalTypes: approvalTypes, reviewRequirements, ...fields } = payload;
    if (
      member.agentRank &&
      (approvalTypes !== undefined || fields.requireFrontendDesignApproval !== undefined)
    )
      return yield* Effect.fail(problem(403, "A person must set human approval rules."));
    const requiredHumanApprovalTypes = yield* store.validateHumanApprovalTypes(
      member,
      approvalTypes ?? [],
    );
    const project = yield* store.insertProject({
      ...fields,
      requiredHumanApprovalTypes,
      leadId,
      organisationId: member.organisationId,
      createdByUserId: member.id,
      defaultStateId,
    });
    if (!project) return yield* Effect.fail(problem(409, "A project already uses that key."));
    if (reviewRequirements)
      yield* store.writeReviewRequirements(member, project.id, project.version, reviewRequirements);
    yield* store.insertStates(defaultStates(member.organisationId, project.id, defaultStateId));
    const [counter] = yield* store.takeIssueNumber(member.organisationId, project.id);
    if (!counter)
      return yield* Effect.fail(problem(500, "The project could not allocate its first issue."));
    const number = counter.nextIssueNumber - 1;
    const tracker = yield* store.insertTracker({
      organisationId: member.organisationId,
      projectId: project.id,
      number,
      identifier: `${project.key}-${number}`,
      type: "tracker",
      title: "General updates",
      summary: "One-off requests without a dedicated tracker need a place to be recorded.",
      description: "File one-off requests here when they do not have a dedicated tracker.",
      stateId: defaultStateId,
      createdById: member.id,
    });
    if (!tracker)
      return yield* Effect.fail(problem(500, "The General updates tracker could not be created."));
    yield* store.recordActivity(
      issueActivityInput(member, tracker.id, "issue.created", { mentionUserIds: [] }),
    );
    return projectDto(project, lead, null, member);
  });
}

export function assignProjectWith(
  store: ProjectWriteStore,
  member: Member,
  reference: string,
  payload: typeof ProjectAssignment.Type,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    if (member.agentRank)
      return yield* Effect.fail(problem(403, "Project initiative changes require a human member."));
    const { project, lead, actor } = yield* store.requireProjectWrite(member, reference);
    yield* store.requireScopedAdmin(member);
    if (actor.role !== "admin" && actor.id !== project.leadId) {
      return yield* Effect.fail(
        problem(403, "Project assignment requires the project lead or an organisation admin."),
      );
    }
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before editing."));
    if (project.version !== payload.version)
      return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
    if (
      (payload.initiativeId?.toLowerCase() ?? null) !== project.initiativeId &&
      (Object.keys(project.humanApprovalApprovers).length ||
        Object.keys(project.humanApprovalRules).length)
    )
      return yield* Effect.fail(problem(409, "Clear named approvers before moving the project."));
    yield* validateProjectInitiativeWith(store, member, payload.initiativeId);
    const saved = yield* store.assignProject(
      member.organisationId,
      project.id,
      payload.version,
      payload.initiativeId,
    );
    if (!saved) return yield* Effect.fail(problem(409, "The project version is stale."));
    return projectDto(saved, lead, null, actor);
  });
}

export function editProjectWith(
  store: ProjectWriteStore,
  member: Member,
  reference: string,
  data: ProjectEdit,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    const { project, actor, policy } = yield* store.requireProjectWrite(member, reference);
    if (data.archived !== undefined || data.fields?.initiativeId !== undefined)
      yield* store.requireScopedAdmin(member);
    if (actor.role !== "admin" && actor.id !== project.leadId) {
      return yield* Effect.fail(
        problem(403, "Project changes require the project lead or an organisation admin."),
      );
    }
    const version = data.fields?.version ?? data.version;
    if (version !== undefined && version !== project.version) {
      return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
    }
    let changes: ProjectChanges;
    if (data.archived !== undefined) {
      if (data.archived === Boolean(project.archivedAt))
        return yield* projectView(store, member, project.id);
      changes = {
        archivedAt: data.archived ? new Date() : null,
        archivedByUserId: data.archived ? member.id : null,
      };
    } else if (data.fields) {
      if (project.archivedAt)
        return yield* Effect.fail(problem(409, "Unarchive the project before editing."));
      const {
        version: _,
        key,
        requiredHumanApprovalTypes,
        humanApprovalApprovers,
        humanApprovalRules,
        reviewRequirements,
        ...fields
      } = data.fields;
      if ((reviewRequirements || fields.initiativeId !== undefined) && version === undefined)
        return yield* Effect.fail(problem(400, "Supply the current project version."));
      if (fields.initiativeId !== undefined)
        yield* validateProjectInitiativeWith(store, member, fields.initiativeId);
      if (
        fields.requireFrontendDesignApproval !== undefined ||
        requiredHumanApprovalTypes !== undefined ||
        humanApprovalApprovers !== undefined ||
        humanApprovalRules !== undefined
      ) {
        if (member.agentRank)
          return yield* Effect.fail(problem(403, "A person must change human approval rules."));
        if (version === undefined)
          return yield* Effect.fail(problem(400, "Supply the current project version."));
      }
      if (key && key !== project.key)
        return yield* Effect.fail(problem(409, "Project keys remain fixed after creation."));
      if (fields.leadId) {
        if (!(yield* store.isActiveLead(member.organisationId, fields.leadId)))
          return yield* Effect.fail(
            problem(400, "The project lead must be an active organisation member."),
          );
      }
      const start = fields.startDate === undefined ? project.startDate : fields.startDate;
      const target = fields.targetDate === undefined ? project.targetDate : fields.targetDate;
      if (start && target && start > target)
        return yield* Effect.fail(
          problem(400, "The project target date must be on or after its start date."),
        );
      const types =
        requiredHumanApprovalTypes === undefined
          ? project.requiredHumanApprovalTypes
          : yield* store.validateHumanApprovalTypes(
              member,
              requiredHumanApprovalTypes,
              project.requiredHumanApprovalTypes,
            );
      const enabled = new Set(types);
      if (fields.requireFrontendDesignApproval ?? project.requireFrontendDesignApproval)
        enabled.add("design");
      const initiativeId =
        fields.initiativeId === undefined
          ? project.initiativeId
          : (fields.initiativeId?.toLowerCase() ?? null);
      const seesInitiative =
        !policy || actor.role === "admin" || (initiativeId && policy.grants.has(initiativeId));
      const namedApproversChanged =
        humanApprovalApprovers !== undefined &&
        (Object.keys(humanApprovalApprovers).length !==
          Object.keys(project.humanApprovalApprovers).length ||
          Object.entries(humanApprovalApprovers).some(
            ([type, id]) => project.humanApprovalApprovers[type.toLowerCase()] !== id.toLowerCase(),
          ));
      const namedRulesChanged =
        humanApprovalRules !== undefined &&
        (Object.keys(humanApprovalRules).length !==
          Object.keys(project.humanApprovalRules).length ||
          Object.entries(humanApprovalRules).some(([type, rule]) => {
            const previous = project.humanApprovalRules[type.toLowerCase()];
            return (
              previous?.mode !== rule.mode ||
              previous.approvers.join(",") !==
                rule.approvers
                  .map((id) => id.toLowerCase())
                  .sort()
                  .join(",")
            );
          }));
      const removesNamedApprovers = [
        ...Object.keys(project.humanApprovalApprovers),
        ...Object.keys(project.humanApprovalRules),
      ].some((type) => !enabled.has(type));
      if (!seesInitiative && (namedApproversChanged || namedRulesChanged || removesNamedApprovers))
        return yield* Effect.fail(
          problem(403, "Editing named approvers requires access to the project initiative."),
        );
      const approvers =
        humanApprovalApprovers === undefined || !seesInitiative
          ? Object.fromEntries(
              Object.entries(project.humanApprovalApprovers).filter(([type]) => enabled.has(type)),
            )
          : yield* store.validateApprovalApprovers(
              member,
              initiativeId,
              humanApprovalApprovers,
              enabled,
              project.id,
            );
      if (
        initiativeId !== project.initiativeId &&
        humanApprovalApprovers === undefined &&
        Object.keys(approvers).length
      )
        return yield* Effect.fail(
          problem(409, "Clear or reassign named approvers before moving the project."),
        );
      const rules: Record<string, HumanApprovalRules[string]> = {};
      const rawRules = humanApprovalRules ?? project.humanApprovalRules;
      if (Object.keys(rawRules).length > 200)
        return yield* Effect.fail(problem(400, "Choose at most 200 human approval rules."));
      for (const [key, rule] of Object.entries(rawRules)) {
        const type = key.toLowerCase();
        if (humanApprovalRules === undefined && !enabled.has(type)) continue;
        if (!enabled.has(type) || Object.hasOwn(rules, type) || Object.hasOwn(approvers, type))
          return yield* Effect.fail(
            problem(400, "Choose one rule for an enabled type and clear its single reviewer."),
          );
        if (humanApprovalRules === undefined && initiativeId !== project.initiativeId)
          return yield* Effect.fail(
            problem(409, "Clear or reassign named approvers before moving the project."),
          );
        const ids = rule.approvers.map((id) => id.toLowerCase()).sort();
        if (humanApprovalRules !== undefined && seesInitiative) {
          for (const id of ids)
            yield* store.validateApprovalApprovers(
              member,
              initiativeId,
              { [type]: id },
              enabled,
              project.id,
            );
        }
        const old = project.humanApprovalRules[type];
        const same =
          initiativeId === project.initiativeId &&
          old?.mode === rule.mode &&
          old.approvers.join(",") === ids.join(",");
        rules[type] = {
          mode: rule.mode,
          approvers: ids,
          ruleVersion: same ? old.ruleVersion : crypto.randomUUID(),
        };
      }
      changes = {
        ...fields,
        requiredHumanApprovalTypes: types,
        humanApprovalApprovers: approvers,
        humanApprovalRules: rules,
      };
    } else {
      return yield* Effect.fail(problem(400, "Supply project changes."));
    }
    const saved = yield* store.updateProject(
      member.organisationId,
      project.id,
      project.version,
      changes,
    );
    if (!saved) return yield* Effect.fail(problem(409, "The project version is stale."));
    if (data.fields?.reviewRequirements)
      yield* store.writeReviewRequirements(
        member,
        saved.id,
        saved.version,
        data.fields.reviewRequirements,
      );
    if (
      (saved.requireFrontendDesignApproval && !project.requireFrontendDesignApproval) ||
      saved.requiredHumanApprovalTypes.some(
        (type) => !project.requiredHumanApprovalTypes.includes(type),
      )
    )
      yield* store.reconcileReadiness(member, saved);
    return yield* projectView(store, member, project.id);
  });
}
