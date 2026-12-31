/**
 * `GET /users`, the one handler for the route: the people directory (the
 * whole organisation, or those who reach a project), the decision
 * assignees of a project, initiative reviewers, and the administrators' access view.
 */
import { http } from "msw";

import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { accessMode, readableProjects, signedInPerson } from "@/mocks/scope.ts";

import { accessView, readableInitiatives } from "./admin.ts";
import { eligibleReviewer, policyFor } from "./document-reviews-store.ts";
import { decisionAssignees } from "./decisions.ts";
import { directRoles } from "./project-store.ts";

import type { UserChoice } from "@/integrations/people/types.ts";
import type { FixturePerson } from "@/mocks/fixtures/people.ts";

function choice(person: FixturePerson): UserChoice {
  return {
    id: person.id,
    displayName: person.displayName,
    username: person.username,
    kind: person.kind,
    email: person.email,
    initiativeMemberships: null,
    ownedInitiativeIds: null,
    lastActiveAt: person.lastActiveAt,
  };
}

/**
 * The directory, or under scoped access those who reach `project` or any of
 * `projectKeys`.
 */
function directory(url: URL) {
  const reference = url.searchParams.get("project");

  const keys = url.searchParams
    .getAll("projectKeys")
    .map((key) => key.toUpperCase());

  const kind = url.searchParams.get("kind");
  const search = url.searchParams.get("q")?.toLowerCase() ?? "";

  const self = signedInPerson();

  // The signed-in persona has grants to single projects of its own.
  const matching = everyone
    .map((person) => (person.id === self.id ? self : person))
    .filter(
      ({ kind: own, displayName, email }) =>
        (kind === null || own === kind) &&
        [displayName, email].some((text) =>
          text?.toLowerCase().includes(search),
        ),
    );

  if (reference === null && keys.length === 0)
    return pageResponse(
      matching.map((person) => choice(person)),
      url,
    );

  const wanted = reference?.toUpperCase();

  const named = readableProjects().filter((item) =>
    wanted === undefined
      ? keys.includes(item.key)
      : item.key === wanted || item.id.toUpperCase() === wanted,
  );

  if (reference !== null && named.length === 0)
    return problem(404, "Project not found.");

  const reach = matching.filter((person) =>
    named.some(
      ({ id, initiativeId, key }) =>
        accessMode() !== "scoped" ||
        person.isAdmin ||
        person.roles[initiativeId ?? ""] !== undefined ||
        directRoles(person.id).some(({ projectId }) => projectId === id) ||
        person.contributingProjectKeys?.includes(key),
    ),
  );

  return pageResponse(
    reach.map((person) => choice(person)),
    url,
  );
}

function initiativeReviewers(homeId: string, url: URL) {
  const homeKind = "initiative";
  const query = url.searchParams;

  if (
    query.has("project") ||
    query.has("projectKeys") ||
    query.has("decisionAssignees") ||
    query.get("kind") === "agent"
  )
    return problem(400, "Choose an initiative and human reviewers only.");

  const home = readableInitiatives().find(({ id }) => id === homeId);

  if (!home || !policyFor(homeKind, homeId)?.canManage)
    return problem(404, "Initiative not found.");

  if (home.archived || home.ancestorArchived) return pageResponse([], url);

  return pageResponse(
    everyone
      .filter(({ id }) => eligibleReviewer(id, { homeKind, homeId }))
      .map((person) => choice(person)),
    url,
  );
}

export const handlers = [
  http.get(
    "*/api/v1/users",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const query = url.searchParams;
      const keys = query.getAll("projectKeys");

      if (
        keys.length > 100 ||
        keys.some((key) => !key || key.length > 120 || key !== key.trim())
      )
        return problem(400, "The request contains invalid fields.");

      if (query.get("view") === "initiativeAccess") return accessView(url);

      if (query.has("membership"))
        return problem(
          400,
          "The membership filter requires the initiative access view.",
        );

      const homeId = query.get("reviewInitiative");

      if (homeId !== null)
        return initiativeReviewers(homeId.toLowerCase(), url);

      if (query.has("projectKeys") && query.has("project"))
        return problem(400, "Name one project or several, not both.");

      if (query.get("decisionAssignees") === "true")
        return decisionAssignees(url);

      return directory(url);
    }),
  ),
];
