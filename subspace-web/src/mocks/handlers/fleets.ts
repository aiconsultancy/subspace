import { http } from "msw";

import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { mockState } from "@/mocks/state.ts";

const fleet = {
  id: "00000000-0000-4000-8000-000000000040",
  name: "Example fleet",
};

const repository = "example/project";

const entry = {
  id: "00000000-0000-4000-8000-000000000041",
  kind: "repository.checkout",
  outcome: "failed",
  subject: repository,
  summary: "GitHub denied read access.",
  actorName: "Example officer",
  actorId: "00000000-0000-4000-8000-000000000042",
  occurredAt: "2026-01-02T03:04:05.000Z",
};

export const handlers = [
  http.get(
    "*/api/v1/fleets",
    mockRoute(({ request }) => pageResponse([fleet], new URL(request.url))),
  ),
  http.get(
    "*/api/v1/fleets/:fleetId/activity",
    mockRoute(({ params, request }) => {
      if (mockState().persona !== "admin")
        return problem(
          403,
          "Fleet activity is available to its agents and organisation administrators.",
        );

      if (params["fleetId"] !== fleet.id)
        return problem(404, "Fleet not found.");
      const url = new URL(request.url);

      const matches = ["kind", "outcome", "subject"].every((field) => {
        const filter = url.searchParams.get(field);

        return (
          filter === null ||
          (field === "kind" && filter === entry.kind) ||
          (field === "outcome" && filter === entry.outcome) ||
          (field === "subject" && filter === entry.subject)
        );
      });

      return pageResponse(matches ? [entry] : [], url);
    }),
  ),
];
