import { Effect } from "effect";
import { isAdministrator } from "../../identity";
import { type Caller, confirmCallerWith } from "../../people";
import { problem, staleVersion } from "../../problems";
import { updateRegistration } from "../agent-catalogue/policy";
import { validateAssignee } from "../decision-writes/proposal-routing";
import type { ServiceAgentStore } from "./contract";

const adminOnly = () =>
  problem(403, "Only an organisation administrator may replace a service identity's assignee.");

export interface ServiceReassignment {
  readonly assigneeId: string;
  readonly version?: number | undefined;
}

/** Change only the assignee under the organisation's lock, never the identity's standing or keys. */
export function reassignServiceAgentWith(
  store: ServiceAgentStore,
  member: Caller,
  agentId: string,
  payload: ServiceReassignment,
) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(adminOnly());
    const organisationId = member.organisationId;
    const id = agentId.toLowerCase();
    return yield* store.transaction(member, (tx) =>
      Effect.gen(function* () {
        const caller = yield* confirmCallerWith(tx.recheck, member);
        if (!isAdministrator(caller)) return yield* Effect.fail(adminOnly());
        const service = yield* tx.recheck.serviceGrant(organisationId, id);
        const old = service && (yield* tx.agents.agentById(organisationId, id));
        if (!service || !old)
          return yield* Effect.fail(problem(404, "Service identity not found."));
        if (payload.version !== undefined && payload.version !== old.version)
          return yield* Effect.fail(staleVersion("agent", old.version));
        const project = yield* tx.project(organisationId, service.projectId);
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        const assigneeId = payload.assigneeId.toLowerCase();
        yield* validateAssignee(tx.assignees, caller, project, assigneeId);
        yield* tx.setAssignee(organisationId, old.id, assigneeId);
        const saved = yield* updateRegistration(tx.agents, old, {});
        yield* tx.agents.audit(caller, {
          action: "serviceAgentAssigneeChanged",
          entityType: "Agent",
          entityId: saved.id,
          projectId: project.id,
          summary: "Changed the person a service identity's proposals are assigned to.",
          changes: { from: service.assigneeId, to: assigneeId },
        });
        return { agentId: saved.id, projectId: project.id, assigneeId, version: saved.version };
      }),
    );
  });
}
