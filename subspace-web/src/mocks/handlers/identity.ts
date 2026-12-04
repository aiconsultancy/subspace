/** `GET /me` and `GET /me/initiatives` for the signed-in persona. */
import { HttpResponse, http } from "msw";

import { mockRoute, problem } from "@/mocks/http.ts";
import {
  accessMode,
  features,
  memberInitiatives,
  signedInPerson,
  waitsForAccess,
} from "@/mocks/scope.ts";
import { mockState } from "@/mocks/state.ts";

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
    features: features(),
    initiativeAccessMode: accessMode(),
    accessStatus:
      scoped && waitsForAccess() ? "waitingForInitiative" : "available",
  };
}

export const handlers = [
  http.get(
    "*/api/v1/me",
    mockRoute(() => HttpResponse.json(me())),
  ),

  http.get(
    "*/api/v1/me/initiatives",
    mockRoute(() => {
      // Before scoped access, someone in no initiative is simply refused.
      if (mockState().api !== "accessContract" && waitsForAccess())
        return problem(403, "You are not a member of any initiative.");

      return HttpResponse.json({ items: memberInitiatives() });
    }),
  ),
];
