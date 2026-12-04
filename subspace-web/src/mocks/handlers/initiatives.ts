/**
 * `GET /initiatives/{id}/daily-updates`, for the initiatives the persona
 * reaches. `GET /initiatives` itself is in `admin.ts`, with the rosters
 * that decide who reaches what.
 */
import { HttpResponse, http } from "msw";

import { dailyUpdates } from "@/mocks/fixtures/initiatives-daily-updates.ts";
import { mockRoute, problem } from "@/mocks/http.ts";

import { readableInitiatives } from "./admin.ts";

export const handlers = [
  http.get<{ id: string }>(
    "*/api/v1/initiatives/:id/daily-updates",
    mockRoute(({ params, request }) => {
      if (!readableInitiatives().some((item) => item.id === params.id))
        return problem(404, "Initiative not found.");

      const url = new URL(request.url);
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 20 : Number(rawLimit);

      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        return problem(400, "Use a limit from 1 to 100 (default 20).", {
          errors: { limit: ["Out of range."] },
        });

      const before = url.searchParams.get("before");

      const matching = dailyUpdates.filter(
        (update) =>
          update.initiativeId === params.id &&
          (before === null || update.reportDate < before),
      );

      const items = matching.slice(0, limit);
      const last = items.at(-1);

      return HttpResponse.json({
        items,
        nextBefore:
          matching.length > limit && last !== undefined
            ? last.reportDate
            : null,
      });
    }),
  ),
];
