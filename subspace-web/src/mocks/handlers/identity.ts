/** `GET /me` and `GET /me/initiatives` for the signed-in persona. */
import { HttpResponse, http } from "msw";

import { mockRoute } from "@/mocks/http.ts";
import {
  accessMode,
  features,
  memberInitiatives,
  signedInPerson,
  waitsForAccess,
} from "@/mocks/scope.ts";
import { livePosition } from "@/mocks/state.ts";

import type { Me } from "@/integrations/identity/types.ts";

function me(): Me {
  const person = signedInPerson();
  const scoped = accessMode() === "scoped";

  return {
    userId: person.id,
    kind: person.kind,
    displayName: person.displayName,
    email: person.email,
    username: person.username,
    agentName: null,
    agentRank: null,
    fleet: null,
    ship: null,
    fleetId: null,
    shipId: null,
    isAdmin: person.isAdmin,
    role: person.isAdmin ? "admin" : "member",
    roleSource: "token",
    features:
      person.projectMembershipRoles === true
        ? [...features, "projectMembershipRoles"]
        : features,
    initiativeAccessMode: accessMode(),
    accessStatus:
      scoped && waitsForAccess() ? "waitingForInitiative" : "available",
  };
}

export const handlers = [
  http.get(
    "*/api/v1/me",
    mockRoute(() =>
      HttpResponse.json(me(), {
        headers: { "Updates-Position": livePosition() },
      }),
    ),
  ),

  http.get(
    "*/api/v1/me/initiatives",
    mockRoute(() => HttpResponse.json({ items: memberInitiatives() })),
  ),
];
