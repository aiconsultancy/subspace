import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { isAdministrator, keyOnlySubject, type Member } from "../../identity";
import { problem } from "../../problems";
import {
  assignmentFields,
  checkAgentNames,
  insertRegistration,
  profileFields,
} from "../agent-catalogue/policy";
import { readCertificate, registerCertificate } from "../credential-management/policy";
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

export interface ServiceEnrolled {
  readonly agentId: string;
  readonly credentialId: string;
  readonly fingerprint: string;
  readonly projectId: string;
  readonly assigneeId: string;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Registers a service identity under the organisation's lock: a new key-only agent of the rank
 * `crew` in the named fleet, with no ship and no IRC nick, confined to one project, with one key
 * credential of scope `api` only. Only a person who administers the organisation may enrol one.
 * The agent, its confinement, its credential and the audit rows commit together or not at all.
 */
export function enrolServiceAgentWith(
  store: ServiceAgentStore,
  member: Member,
  payload: ServiceEnrolment,
) {
  return Effect.gen(function* () {
    if (!isAdministrator(member))
      return yield* Effect.fail(
        problem(403, "Service identities are enrolled by an organisation administrator."),
      );
    const certificate = yield* readCertificate(payload.certificate);
    const organisationId = member.organisationId;
    return yield* store.transaction(organisationId, (tx) =>
      Effect.gen(function* () {
        const fleet = yield* tx.agents.lockFleet(
          organisationId,
          uuid.test(payload.fleet) ? { id: payload.fleet } : { slug: payload.fleet },
        );
        if (!fleet) return yield* Effect.fail(problem(404, "Fleet not found."));
        const project = yield* tx.project(organisationId, payload.projectId);
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        if (project.archived) return yield* Effect.fail(problem(409, "The project is archived."));
        const assigneeId = payload.assigneeId ?? member.id;
        if (!(yield* tx.activePerson(organisationId, assigneeId)))
          return yield* Effect.fail(
            problem(404, "The assignee must be an active person of this organisation."),
          );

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
          registeredById: member.id,
        });
        yield* tx.confine({
          organisationId,
          userId: agent.id,
          projectId: project.id,
          assigneeId,
          createdById: member.id,
        });
        const credential = yield* registerCertificate(tx.credentials, {
          organisationId,
          userId: agent.id,
          certificate,
          scopes: ["api"],
          label: payload.label ?? null,
          createdById: member.id,
        });
        yield* tx.agents.audit(member, {
          action: "serviceAgentEnrolled",
          entityType: "Agent",
          entityId: agent.id,
          projectId: project.id,
          summary: "Enrolled a service identity confined to one project's decisions.",
          changes: { fleetId: fleet.id, projectId: project.id, assigneeId, rank: "crew" },
        });
        yield* tx.agents.audit(member, {
          action: "agentCredentialAdded",
          entityType: "AgentCredential",
          entityId: credential.id,
          summary: "Added a key credential to a service identity.",
          changes: {
            agentId: agent.id,
            fingerprint: credential.fingerprint,
            scopes: credential.scopes,
          },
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
