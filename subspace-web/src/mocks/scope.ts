/**
 * What the signed-in persona may see, by the API mode. Handlers use these
 * rules so every area of the mock agrees on scope.
 */
import { issueThreadArchiveFeature } from "@/integrations/identity/types.ts";

import { listedFleets } from "./fixtures/fleets.ts";
import { initiatives } from "./fixtures/initiatives.ts";
import { personaPeople } from "./fixtures/people.ts";
import { projects } from "./handlers/project-store.ts";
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

export function hasProjectAdminTools() {
  const person = signedInPerson();

  return person.isAdmin && person.projectMembershipRoles === true;
}

export function accessMode() {
  return mockState().api === "accessContract" ? "scoped" : "organisation";
}

/** The feature flag of the decision lifecycle (assignment, withdrawal, comments, primary issues). */
export const decisionLifecycleFeature = "decisionLifecycle";

/** The capabilities this mock API advertises in `/me.features`. */
export const features = [
  accessContractFeature,
  decisionLifecycleFeature,
  issueThreadArchiveFeature,
  "projectEvidence",
  "globalSearch",
  "fleetAccess",
  "documents",
  "documentHomes",
  "documentNesting",
  "documentIssueLinks",
  "issueDocuments",
  "documentComments",
  "documentReviews",
  "documentTemplates",
  "documentFavourites",
  "peopleByProjects",
  "referenceCards",
];

/** True when the persona is not an admin and has no initiative or project access. */
export function waitsForAccess() {
  const person = signedInPerson();

  return (
    !person.isAdmin &&
    Object.keys(person.roles).length === 0 &&
    !projects.some(
      (project) =>
        !project.archived && directProjectAccess(project) !== undefined,
    )
  );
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

function directProjectAccess(project: Project) {
  if (
    project.initiativeId === null ||
    accessMode() !== "scoped" ||
    !signedInPerson().contributingProjectKeys?.includes(project.key)
  )
    return;

  return {
    role: "contributor",
    source: "direct",
    fromInitiativeId: null,
    canEditWork: true,
    canManageSettings: false,
    canManageMembers: false,
  } satisfies Project["access"];
}

/**
 * The persona's access to one initiative, or undefined when it has none.
 * In organisation mode everyone reaches every initiative, even someone in
 * none: the API never makes them wait.
 */
export function initiativeAccess(initiativeId: string) {
  const person = signedInPerson();
  const { api } = mockState();

  if (api === "organisation") return organisationAccess(person.isAdmin);

  const role = person.roles[initiativeId] ?? null;

  if (role === null && !person.isAdmin) return;

  return accessFor(role, person.isAdmin);
}

/**
 * In organisation mode `GET /me/initiatives` lists only the initiatives the
 * person is a member of (an owner is not a member), each with the
 * organisation-wide access.
 */
function isMemberOf(initiativeId: string) {
  const role = signedInPerson().roles[initiativeId];

  return role === "viewer" || role === "contributor";
}

/** `GET /me/initiatives` for the persona, sorted as the API sorts. */
export function memberInitiatives(): MemberInitiative[] {
  const organisation = mockState().api === "organisation";

  return initiatives.flatMap((initiative) => {
    if (organisation && !isMemberOf(initiative.id)) return [];

    const access = initiativeAccess(initiative.id);

    if (access === undefined) return [];

    // The API names one primary fleet, the first.
    const [fleetId = null] = initiative.fleetIds;

    return [
      {
        id: initiative.id,
        name: initiative.name,
        channels: initiative.channels,
        stakeholders: [],
        access,
        fleetId,
        fleet: listedFleets().find(({ id }) => id === fleetId) ?? null,
        fleetIds: [...initiative.fleetIds],
        effectiveFleetIds: [...initiative.fleetIds],
      },
    ];
  });
}

/** Projects the persona may read. */
export function readableProjects(): Project[] {
  return projects.flatMap((project) => {
    const access = directProjectAccess(project);

    if (access) return [{ ...project, access }];

    if (hasProjectAdminTools())
      return [
        {
          ...project,
          access: {
            ...organisationAccess(true),
            source: "organisationAdmin",
            canManageMembers:
              !project.archived && project.initiativeId !== null,
            canEditWork: !project.archived,
          },
        },
      ];

    if (project.initiativeId === null)
      return accessMode() === "organisation" || signedInPerson().isAdmin
        ? [project]
        : [];

    return initiativeAccess(project.initiativeId) ? [project] : [];
  });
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

/**
 * Can the persona change work in this project, as the API's project write
 * check decides it? Organisation mode lets everyone write. With initiative
 * access, a project outside any initiative takes changes from
 * administrators only.
 */
export function canEditProject(project: Project) {
  if (directProjectAccess(project)) return true;

  if (project.initiativeId === null)
    return accessMode() === "organisation" || signedInPerson().isAdmin;

  return initiativeAccess(project.initiativeId)?.canEditWork === true;
}

/** The human project lead with write access, or an administrator. */
export function canManageProject(project: Project) {
  const person = signedInPerson();

  return (
    person.kind === "human" &&
    canEditProject(project) &&
    (person.isAdmin || person.id === project.leadId)
  );
}
