import { randomUUID } from "node:crypto";
import { Clock, Effect } from "effect";
import { isAdministrator, keyOnlySubject } from "../../identity";
import { type Caller, confirmCallerWith } from "../../people";
import { problem } from "../../problems";
import {
  assignmentFields,
  checkAgentNames,
  insertRegistration,
  profileFields,
} from "../agent-catalogue/policy";
import { isUuid } from "../../validation";
import { olderInstanceLive } from "../api-instances/policy";
import { addAgentCredential, readCertificate } from "../credential-management/policy";
import { validateAssignee } from "../decision-writes/proposal-routing";
import type { ServiceAgentStore } from "./contract";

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

const adminOnly = () =>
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
    if (!isAdministrator(member)) return yield* Effect.fail(adminOnly());
    const certificate = yield* readCertificate(payload.certificate);
    const organisationId = member.organisationId;
    return yield* store.transaction(member, (tx) =>
      Effect.gen(function* () {
        const caller = yield* confirmCallerWith(tx.recheck, member);
        if (!isAdministrator(caller)) return yield* Effect.fail(adminOnly());
        if (yield* olderInstanceLive(tx.instances, new Date(yield* Clock.currentTimeMillis)))
          return yield* Effect.fail(
            problem(
              409,
              "An older API instance is serving this database. Enrol a service identity once every instance runs this version.",
            ),
          );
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
        // Its agent row stays deactivated, so that an API from before service identities never
        // serves it; its `service_agents` row is what makes it active here.
        const agent = yield* insertRegistration(tx.agents, {
          ...registration,
          active: false,
          id,
          organisationId,
          registeredById: caller.id,
        });
        yield* tx.confine({
          organisationId,
          userId: agent.id,
          projectId: project.id,
          assigneeId,
          createdById: caller.id,
        });
        yield* tx.agents.audit(caller, {
          action: "serviceAgentEnrolled",
          entityType: "Agent",
          entityId: agent.id,
          projectId: project.id,
          summary: "Enrolled a service identity confined to one project's decisions.",
          changes: { fleetId: fleet.id, projectId: project.id, assigneeId, rank: "crew" },
        });
        const credential = yield* addAgentCredential(
          tx.credentials,
          caller,
          {
            organisationId,
            userId: agent.id,
            certificate,
            scopes: ["decisions"],
            label: payload.label ?? null,
            createdById: caller.id,
          },
          "Added a key credential to a service identity.",
        );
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
