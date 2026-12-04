/**
 * Files attached to issues: the list on an issue, and the bytes behind each
 * attachment's `url`.
 */
import { HttpResponse, http } from "msw";

import { fileBytes, fileSeeds } from "@/mocks/fixtures/issues-files.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";

import { attachmentOf } from "./issues-shapes.ts";
import { findIssue, issueStore, keyOf } from "./issues-store.ts";

/** True when the file is on an issue the persona can read, or a comment on one. */
function readable(id: string) {
  const seed = fileSeeds.find((file) => file.id === id);

  if (!seed) return false;

  if (seed.issue !== null) return findIssue(seed.issue) !== undefined;

  return issueStore().comments.some(
    (comment) =>
      comment.mediaIds.includes(id) &&
      issueStore().issues.some(
        (issue) =>
          issue.id === comment.issueId && findIssue(keyOf(issue)) !== undefined,
      ),
  );
}

export const handlers = [
  http.get(
    "*/api/v1/issues/attachments/:id",
    mockRoute(async ({ params }) => {
      const id = String(params["id"]);
      const seed = fileSeeds.find((file) => file.id === id);

      if (!seed || !readable(id))
        return problem(404, "This file isn't available.");

      const bytes = await fileBytes(seed);

      return new HttpResponse(bytes.slice().buffer, {
        headers: {
          "Content-Type": seed.contentType,
          "Content-Length": String(bytes.byteLength),
          "Content-Disposition": `inline; filename="${seed.fileName}"`,
        },
      });
    }),
  ),

  http.get(
    "*/api/v1/issues/:reference/attachments",
    mockRoute(async ({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue)
        return problem(
          404,
          "This issue isn't available. It doesn't exist, or you don't have access to it.",
        );

      const files = fileSeeds.filter((file) => file.issue === keyOf(issue));

      const items = await Promise.all(
        files.map(async (file) => {
          const bytes = await fileBytes(file);

          return attachmentOf(file.id, bytes.byteLength);
        }),
      );

      return paginate(items, new URL(request.url));
    }),
  ),
];
