/**
 * What the signed-in persona may see, by the API mode. Handlers use these
 * rules so every area of the mock agrees on scope.
 */
import { initiatives } from "./fixtures/initiatives.ts";
import { personaPeople } from "./fixtures/people.ts";
import { projects } from "./fixtures/projects.ts";
import { mockState } from "./state.ts";

import type {
  InitiativeAccess,
  InitiativeRole,
  MemberInitiative,
} from "@/integrations/identity/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** The feature flag of the initiative access contract. */
export const accessContractFeature = "initiativeMembershipRoles";

export function signedInPerson() {
  return personaPeople[mockState().persona];
}

export function accessMode() {
  return mockState().api === "accessContract" ? "scoped" : "organisation";
}

/** The feature flag of the decision lifecycle (assignment, withdrawal, comments, primary issues). */
export const decisionLifecycleFeature = "decisionLifecycle";

/** `/me.features`: the API sends both flags together; before the contract, neither. */
export function features(): string[] {
  return mockState().api === "today"
    ? []
    : [accessContractFeature, decisionLifecycleFeature];
}

/** True when the persona belongs to no initiative and is not an admin. */
export function waitsForAccess() {
  const person = signedInPerson();

  return !person.isAdmin && Object.keys(person.roles).length === 0;
}

function accessFor(role: InitiativeRole | null, admin: boolean) {
  const owner = role === "owner" || admin;

  return {
    role,
    source: admin && role === null ? "organisationAdmin" : "direct",
    fromInitiativeId: null,
    canEditWork: owner || role === "contributor",
    canManageSettings: owner,
    canManageMembers: owner,
    canTransferOwnership: owner,
  } satisfies InitiativeAccess;
}

function organisationAccess(admin: boolean) {
  return {
    role: null,
    source: admin ? "organisationAdmin" : "organisation",
    fromInitiativeId: null,
    canEditWork: true,
    canManageSettings: admin,
    canManageMembers: admin,
    canTransferOwnership: admin,
  } satisfies InitiativeAccess;
}

/** The persona's access to one initiative, or null when it has none. */
export function initiativeAccess(initiativeId: string) {
  const person = signedInPerson();
  const { api } = mockState();

  if (api === "today") return waitsForAccess() ? undefined : null;

  if (api === "organisation")
    return waitsForAccess() ? undefined : organisationAccess(person.isAdmin);

  const role = person.roles[initiativeId] ?? null;

  if (role === null && !person.isAdmin) return;

  return accessFor(role, person.isAdmin);
}

/** `GET /me/initiatives` for the persona, sorted as the API sorts. */
export function memberInitiatives(): MemberInitiative[] {
  return initiatives.flatMap((initiative) => {
    const access = initiativeAccess(initiative.id);

    if (access === undefined) return [];

    return [
      {
        id: initiative.id,
        name: initiative.name,
        channels: initiative.channels,
        stakeholders: [],
        access,
        fleetId: null,
        fleet: null,
      },
    ];
  });
}

/** Projects the persona may read. */
export function readableProjects(): Project[] {
  return projects.filter(
    (project) =>
      project.initiativeId !== null &&
      initiativeAccess(project.initiativeId) !== undefined,
  );
}

export function canReadProject(key: string) {
  return readableProjects().some(
    (project) => project.key === key.toUpperCase() && !project.archived,
  );
}

/** A readable project by key or id, archived ones included. */
export function readableProject(reference: string) {
  const wanted = reference.toUpperCase();

  return readableProjects().find(
    (project) => project.key === wanted || project.id.toUpperCase() === wanted,
  );
}
