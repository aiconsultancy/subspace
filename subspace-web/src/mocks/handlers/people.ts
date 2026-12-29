/**
 * `GET /users`, the one handler for the route: the people directory (the
 * whole organisation, or those who reach a project), the decision
 * assignees of a project, initiative reviewers, and the administrators' access view.
 */
import { http } from "msw";

import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { accessMode, readableProjects } from "@/mocks/scope.ts";

import { accessView, readableInitiatives } from "./admin.ts";
import { eligibleReviewer, policyFor } from "./document-reviews-store.ts";
import { decisionAssignees } from "./decisions.ts";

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

/** The directory, or with `project` those who reach it under scoped access. */
function directory(url: URL) {
  const reference = url.searchParams.get("project");
  const kind = url.searchParams.get("kind");

  const matching = everyone.filter(
    (person) => kind === null || person.kind === kind,
  );

  if (reference === null)
    return pageResponse(
      matching.map((person) => choice(person)),
      url,
    );

  const wanted = reference.toUpperCase();

  const project = readableProjects().find(
    (item) => item.key === wanted || item.id.toUpperCase() === wanted,
  );

  if (!project) return problem(404, "Project not found.");

  const initiativeId = project.initiativeId ?? "";

  const reach = matching.filter(
    (person) =>
      accessMode() !== "scoped" ||
      person.isAdmin ||
      person.roles[initiativeId] !== undefined,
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

      if (query.get("view") === "initiativeAccess") return accessView(url);

      if (query.has("membership"))
        return problem(
          400,
          "The membership filter requires the initiative access view.",
        );

      const homeId = query.get("reviewInitiative");

      if (homeId !== null)
        return initiativeReviewers(homeId.toLowerCase(), url);

      if (query.get("decisionAssignees") === "true")
        return decisionAssignees(url);

      return directory(url);
    }),
  ),
];
