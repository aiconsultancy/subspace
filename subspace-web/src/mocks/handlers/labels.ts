/** `GET /labels`: the labels issue forms and filters choose from. */
import { http } from "msw";

import { issueLabels } from "@/mocks/fixtures/issues.ts";
import { mockRoute, pageResponse } from "@/mocks/http.ts";

export const handlers = [
  http.get(
    "*/api/v1/labels",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const archived = url.searchParams.get("includeArchived") === "true";

      return pageResponse(
        Object.values(issueLabels).filter(
          (label) => archived || label.state === "active",
        ),
        url,
      );
    }),
  ),
];
