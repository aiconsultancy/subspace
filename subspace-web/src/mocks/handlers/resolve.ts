/** `POST /resolve`: pull requests by reference. The mock holds no chat uploads. */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { isPullRequestKey } from "@/lib/refs/ref-pattern.ts";
import { pullRequestCards } from "@/mocks/fixtures/pull-requests.ts";
import { mockRoute, problem } from "@/mocks/http.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

type ReferenceCards = components["schemas"]["ReferenceCards"];

function isReference(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 160;
}

function resolve(reference: string): ReferenceCards["items"][number] {
  if (!isPullRequestKey(reference))
    return { reference, kind: "chatUpload", status: "missing", upload: null };

  const pullRequest =
    pullRequestCards.find(
      ({ repository, number }) =>
        `${repository}#${number}`.toLowerCase() === reference.toLowerCase(),
    ) ?? null;

  return {
    reference,
    kind: "pullRequest",
    status: pullRequest === null ? "missing" : "available",
    pullRequest,
  };
}

export const handlers = [
  http.post(
    "*/api/v1/resolve",
    mockRoute(async ({ request }) => {
      const body: unknown = await request.json();
      const references = isRecord(body) ? body["references"] : undefined;

      if (
        !Array.isArray(references) ||
        references.length === 0 ||
        references.length > 50 ||
        !references.every((reference) => isReference(reference))
      )
        return problem(400, "Give 1 to 50 references.");

      return HttpResponse.json({
        items: references.map((reference) => resolve(reference)),
      });
    }),
  ),
];
