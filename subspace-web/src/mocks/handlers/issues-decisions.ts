/**
 * `GET /decisions/{id}` for the decision the sample issues log, so activity
 * can name it by key. Other ids fall through; a decisions area that mocks
 * the route answers first and replaces this.
 */
import { HttpResponse, http } from "msw";

import { loggedDecision } from "@/mocks/fixtures/issues-conversation.ts";
import { mockRoute } from "@/mocks/http.ts";

export const handlers = [
  http.get(
    "*/api/v1/decisions/:id",
    mockRoute(({ params }) => {
      if (params["id"] !== loggedDecision.id) return;

      return HttpResponse.json({
        id: loggedDecision.id,
        identifier: loggedDecision.identifier,
        title: loggedDecision.title,
        status: loggedDecision.status,
      });
    }),
  ),
];
