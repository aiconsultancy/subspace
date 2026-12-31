import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import {
  createPageServices,
  createTestServices,
  signInAs,
} from "@/test/services.ts";

import { apiRefResolver } from "./api.ts";

import type { PathParams } from "msw";

const issue = {
  identifier: "PLAT-7",
  title: "Rotate the signing keys",
  archivedAt: null,
  state: { type: "started", name: "In progress" },
  summary: null,
  parent: null,
  type: "tracker",
  progress: { done: 1, total: 4 },
  assignee: { displayName: "Lynx", kind: "agent" },
  owner: { displayName: "Ada Kim", kind: "human" },
  lastActivityAt: "2026-12-01T10:00:00Z",
};

/** Without a loaded identity, as on an API without cards: it reads the records themselves. */
async function resolver() {
  const services = createTestServices();

  await signInAs(services);

  return apiRefResolver(services.api, services.queryClient);
}

describe("apiRefResolver", () => {
  it("reuses the decision loaded by activity and honours invalidation", async () => {
    const services = createTestServices();
    await signInAs(services);
    const id = "00000000-0000-4000-8000-000000000022";
    const key = "D-00001-PLAT";
    let reads = 0;
    server.use(
      http.get("*/api/v1/decisions/:reference", () => {
        reads += 1;

        return HttpResponse.json({
          id,
          identifier: key,
          title: "Read " + String(reads),
        });
      }),
    );
    const query = decisionQuery(services.api, id);
    await services.queryClient.query(query);
    const resolve = apiRefResolver(services.api, services.queryClient);
    await expect(resolve({ kind: "decision", key })).resolves.toMatchObject({
      title: "Read 1",
    });
    await services.queryClient.invalidateQueries({ queryKey: query.queryKey });
    await expect(resolve({ kind: "decision", key })).resolves.toMatchObject({
      title: "Read 2",
    });
  });

  it("reads an issue by its key", async () => {
    server.use(
      http.get("*/api/v1/issues/PLAT-7", () => HttpResponse.json(issue)),
    );

    const resolve = await resolver();

    await expect(
      resolve({ kind: "issue", key: "PLAT-7" }),
    ).resolves.toMatchObject({
      kind: "issue",
      key: "PLAT-7",
      stateName: "In progress",
      tracker: { done: 1, total: 4 },
      assignee: { name: "Lynx", agent: true },
      owner: { name: "Ada Kim", agent: false },
    });
  });

  it("leaves missing, forbidden and gone keys unresolved", async () => {
    server.use(
      http.get("*/api/v1/issues/PLAT-8", () => problem(403, "No.")),
      http.get("*/api/v1/issues/PLAT-9", () => problem(404, "No.")),
      http.get("*/api/v1/documents/:reference", () => problem(410, "Gone.")),
    );

    const resolve = await resolver();

    await expect(resolve({ kind: "issue", key: "PLAT-8" })).resolves.toBeNull();
    await expect(resolve({ kind: "issue", key: "PLAT-9" })).resolves.toBeNull();
    await expect(
      resolve({ kind: "document", key: "PLAT-DOC-9" }),
    ).resolves.toBeNull();
  });

  it("fails on a server error, so the query can try again", async () => {
    server.use(
      http.get("*/api/v1/issues/:reference", () => problem(500, "Broken.")),
    );

    const resolve = await resolver();

    await expect(resolve({ kind: "issue", key: "PLAT-7" })).rejects.toThrow(
      "Broken.",
    );
  });

  it("names an agent proposer and reads documents", async () => {
    server.use(
      http.get("*/api/v1/decisions/:id", () =>
        HttpResponse.json({
          identifier: "D-00042-PLAT",
          title: "Use one queue",
          status: "proposed",
          madeBy: null,
          madeByAgentName: "Perseus",
          decidedOn: "2026-11-30",
        }),
      ),
      http.get("*/api/v1/documents/:reference", () =>
        HttpResponse.json({
          reference: "PLAT-DOC-4",
          title: "Queue design",
          type: "spec",
          revision: 2,
        }),
      ),
    );

    const resolve = await resolver();

    await expect(
      resolve({ kind: "decision", key: "D-00042-PLAT" }),
    ).resolves.toMatchObject({ proposer: { name: "Perseus", agent: true } });
    await expect(
      resolve({ kind: "document", key: "PLAT-DOC-4" }),
    ).resolves.toStrictEqual({
      kind: "document",
      key: "PLAT-DOC-4",
      title: "Queue design",
      type: "spec",
      revision: 2,
    });
  });

  it("reads the pull requests asked for together in calls of at most 50", async () => {
    const calls: number[] = [];

    server.use(
      http.post<PathParams, { references: string[] }>(
        "*/api/v1/resolve",
        async ({ request }) => {
          const { references } = await request.json();

          calls.push(references.length);

          return HttpResponse.json({
            items: references.map((reference) => ({
              reference,
              kind: "pullRequest",
              status: "missing",
              pullRequest: null,
            })),
          });
        },
      ),
    );

    const resolve = await resolver();

    await Promise.all(
      Array.from({ length: 60 }, async (_, index) =>
        resolve({ kind: "pullRequest", key: `marsh/tracker#${index + 1}` }),
      ),
    );

    // Two tiles of one pull request ask for it once.
    await Promise.all([
      resolve({ kind: "pullRequest", key: "marsh/tracker#43" }),
      resolve({ kind: "pullRequest", key: "marsh/tracker#43" }),
    ]);

    expect(calls).toStrictEqual([50, 10, 1]);
  });

  it("leaves a record that is already loaded as it is", async () => {
    const { api, queryClient } = await createPageServices();
    const detail = await queryClient.query(issueQuery(api, "PLAT-3"));
    const resolve = apiRefResolver(api, queryClient);

    await expect(
      resolve({ kind: "issue", key: "PLAT-3" }),
    ).resolves.toMatchObject({ key: "PLAT-3", title: detail.title });
    expect(queryClient.getQueryData(issueKeys.detail("PLAT-3"))).toBe(detail);
  });

  it("reads a pull request, and null for one Subspace does not know", async () => {
    const resolve = await resolver();

    await expect(
      resolve({ kind: "pullRequest", key: "marsh/tracker#43" }),
    ).resolves.toMatchObject({
      kind: "pullRequest",
      key: "marsh/tracker#43",
      title: "Back off before reconnecting the update stream",
    });
    await expect(
      resolve({ kind: "pullRequest", key: "marsh/tracker#99" }),
    ).resolves.toBeNull();
  });
});
