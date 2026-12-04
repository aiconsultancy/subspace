/** `GET /users`: the people directory and the admin access view. */
import { http } from "msw";

import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { mockState } from "@/mocks/state.ts";

import type { UserChoice } from "@/integrations/people/types.ts";
import type { FixturePerson } from "@/mocks/fixtures/people.ts";

function choice(person: FixturePerson, withAccess: boolean): UserChoice {
  const roles = Object.entries(person.roles);

  return {
    id: person.id,
    displayName: person.displayName,
    username: person.username,
    kind: person.kind,
    email: person.email,
    initiativeMemberships: withAccess
      ? roles.flatMap(([initiativeId, role]) =>
          role === "owner" ? [] : [{ initiativeId, role }],
        )
      : null,
    ownedInitiativeIds: withAccess
      ? roles.flatMap(([initiativeId, role]) =>
          role === "owner" ? [initiativeId] : [],
        )
      : null,
    lastActiveAt: person.lastActiveAt,
  };
}

export const handlers = [
  http.get(
    "*/api/v1/users",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const accessView = url.searchParams.get("view") === "initiativeAccess";

      if (accessView && mockState().api === "today")
        return problem(
          400,
          "Value [initiativeAccess] is not valid for a [UserView] property!",
        );

      if (accessView && !signedInPerson().isAdmin)
        return problem(403, "Only administrators can see initiative access.");

      const withoutMembership = url.searchParams.get("membership") === "none";

      const items = everyone
        .filter(
          (person) =>
            !withoutMembership ||
            (person.kind === "human" && Object.keys(person.roles).length === 0),
        )
        .map((person) => choice(person, accessView));

      return paginate(items, url);
    }),
  ),
];
