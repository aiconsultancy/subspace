/**
 * The files attached to an issue: the sample files of its project
 * (`fixtures/files.ts`) on the issues that carry them. Their bytes are
 * served by `files.ts`.
 */
import { http } from "msw";

import { sampleAttachments } from "@/mocks/fixtures/files.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";

import { findIssue, keyOf } from "./issues-store.ts";

/** The issues that carry their project's sample files. */
const carriers: Readonly<Record<string, string>> = {
  "PLAT-31": "PLAT",
  "MOB-3": "MOB",
};

export const handlers = [
  http.get(
    "*/api/v1/issues/:reference/attachments",
    mockRoute(({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue)
        return problem(
          404,
          "This issue isn't available. It doesn't exist, or you don't have access to it.",
        );

      const projectKey = carriers[keyOf(issue)];

      return pageResponse(
        projectKey === undefined ? [] : sampleAttachments(projectKey),
        new URL(request.url),
      );
    }),
  ),
];
