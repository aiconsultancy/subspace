import { randomUUID } from "node:crypto";
import { isUuid } from "../../validation";
import { readCertificate } from "../credential-management/policy";
import { Effect } from "effect";
import { isAdministrator, keyOnlySubject } from "../../identity";
import { type Caller, confirmCallerWith } from "../../people";
import { problem, staleVersion, validationProblem } from "../../problems";
import {
  updateRegistration,
  assignmentFields,
  checkAgentNames,
  insertRegistration,
  profileFields,
} from "../agent-catalogue/policy";
import { validateAssignee } from "../decision-writes/proposal-routing";
import type { ServiceAgentStore, Restoration, RestorationEdits } from "./contract";

const adminOnly = () =>
  problem(403, "Only an organisation administrator may replace a service identity's assignee.");

/** An administrator's change of a service identity's assignee. */
export interface ServiceReassignment {
  readonly assigneeId: string;
  /**
   * The agent's version the change was made against, as the agent routes take it. Checked only
   * when given; omitted, the change is unversioned.
   */
  readonly version?: number | undefined;
}

/**
 * Replaces a service identity's assignee under the organisation's lock, never its standing or keys:
 * only a person who administers the organisation, as they stand under the lock, and only with an
 * assignee who can answer in its project (`validateAssignee`). The project is fixed at enrolment;
 * reassignment never changes it. The agent's version is advanced as any agent change's is
 * (`agentById`, `updateRegistration`); when the caller gives a version, a change made against an
 * older one is refused (409). The change is audited under the ID the store returns (`saved.id`).
 */
export function reassignServiceAgentWith(
  store: ServiceAgentStore,
  member: Caller,
  agentId: string,
  payload: ServiceReassignment,
) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(adminOnly());
    const organisationId = member.organisationId;
    // The path's UUID may come in either case, and IDs are stored lower-case: SQLite compares text
    // case-sensitively, so the grant and agent lookups need the stored form to match.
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

/** An administrator's enrolment of a service identity, before it is checked. */
export interface ServiceEnrolment {
  readonly name: string;
  readonly model: string;
  /** The installation's fleet, by slug or ID. */
  readonly fleet: string;
  /** The one project whose decisions it may use. */
  readonly projectId: string;
  /** The person its decisions are assigned to: the enrolling administrator unless named. */
  readonly assigneeId?: string | null;
  readonly certificate: string;
  readonly label?: string | null;
}

const enrolAdminOnly = () =>
  problem(403, "Service identities are enrolled by an organisation administrator.");

export interface ServiceEnrolled {
  readonly agentId: string;
  readonly credentialId: string;
  readonly fingerprint: string;
  readonly projectId: string;
  readonly assigneeId: string;
}

/**
 * Registers a service identity under the organisation's lock: a new key-only agent of the rank
 * `crew` in the named fleet, with no ship and no IRC nick, confined to one project, with one key
 * credential of the scope `decisions` alone. Only a person who administers the organisation may
 * enrol one, as they stand under the lock, and its assignee must be able to answer in the project,
 * as decision creation requires. The agent, its confinement, its credential and the audit rows
 * commit together or not at all.
 */
export function enrolServiceAgentWith(
  store: ServiceAgentStore,
  member: Caller,
  payload: ServiceEnrolment,
) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(enrolAdminOnly());
    if (!isUuid(payload.projectId))
      return yield* Effect.fail(validationProblem("projectId", "Expected a UUID."));
    if (payload.assigneeId != null && !isUuid(payload.assigneeId))
      return yield* Effect.fail(validationProblem("assigneeId", "Expected a UUID."));
    const certificate = yield* readCertificate(payload.certificate);
    const organisationId = member.organisationId;
    return yield* store.enrol(member, (tx) =>
      Effect.gen(function* () {
        const caller = yield* confirmCallerWith(tx.recheck, member);
        if (!isAdministrator(caller)) return yield* Effect.fail(enrolAdminOnly());
        const fleet = yield* tx.agents.lockFleet(
          organisationId,
          isUuid(payload.fleet) ? { id: payload.fleet } : { slug: payload.fleet },
        );
        if (!fleet) return yield* Effect.fail(problem(404, "Fleet not found."));
        const project = yield* tx.project(organisationId, payload.projectId);
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        if (project.archived) return yield* Effect.fail(problem(409, "The project is archived."));
        const assigneeId = (payload.assigneeId ?? caller.id).toLowerCase();
        yield* validateAssignee(tx.assignees, caller, project, assigneeId);

        const id = randomUUID();
        const registration = {
          ...profileFields({ name: payload.name, model: payload.model, ircNick: null }, undefined),
          ...assignmentFields("crew", fleet),
          subject: keyOnlySubject(id),
        };
        yield* checkAgentNames(tx.agents, organisationId, registration);
        const agent = yield* insertRegistration(tx.agents, {
          ...registration,
          id,
          organisationId,
          registeredById: caller.id,
        });
        const credential = yield* tx.confineAndIssue(
          {
            organisationId,
            userId: agent.id,
            projectId: project.id,
            assigneeId,
            createdById: caller.id,
          },
          certificate,
          payload.label ?? null,
        );
        yield* tx.agents.audit(caller, {
          action: "serviceAgentEnrolled",
          entityType: "Agent",
          entityId: agent.id,
          projectId: project.id,
          summary: "Enrolled a service identity confined to one project's decisions.",
          changes: { fleetId: fleet.id, projectId: project.id, assigneeId, rank: "crew" },
        });
        const enrolled: ServiceEnrolled = {
          agentId: agent.id,
          credentialId: credential.id,
          fingerprint: credential.fingerprint,
          projectId: project.id,
          assigneeId,
        };
        return enrolled;
      }),
    );
  });
}

/** Store-owned operation. Neither the insert nor the audit can be caught by a caller inside the lock. */
export function restoreLocked(tx: RestorationEdits, member: Caller, payload: Restoration) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(enrolAdminOnly());
    const certificate = yield* readCertificate(payload.certificate);
    const organisationId = member.organisationId;
    const id = payload.agentId.toLowerCase();
    const caller = yield* confirmCallerWith(tx.recheck, member);
    if (!isAdministrator(caller)) return yield* Effect.fail(enrolAdminOnly());
    const grant = yield* tx.recheck.serviceGrant(organisationId, id);
    const old = grant && (yield* tx.agents.agentById(organisationId, id));
    if (!grant || !old || grant.projectId !== payload.projectId.toLowerCase())
      return yield* Effect.fail(problem(404, "Service identity not found."));
    if (old.version !== payload.version)
      return yield* Effect.fail(staleVersion("agent", old.version));
    if (old.active)
      return yield* Effect.fail(problem(409, "The service identity is already active."));
    const project = yield* tx.project(organisationId, grant.projectId);
    if (!project || project.archived)
      return yield* Effect.fail(problem(409, "Service project unavailable."));
    yield* validateAssignee(tx.assignees, caller, project, grant.assigneeId);
    const credential = yield* tx.reissue(id, certificate, payload.label ?? null);
    yield* tx.agents.audit(caller, {
      action: "agentReactivated",
      entityType: "Agent",
      entityId: id,
      projectId: project.id,
      summary: "Reactivated a retired service identity with a new key.",
      changes: { active: true, credentialId: credential.id },
    });
    return {
      agentId: id,
      credentialId: credential.id,
      fingerprint: credential.fingerprint,
      projectId: project.id,
    };
  });
}
