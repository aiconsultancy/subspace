import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { fetchDesignProposals } from "@/integrations/decisions/api.ts";
import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { issueQuery } from "@/integrations/issues/queries.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { answerWithoutCards } from "@/test/reference-cards.ts";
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

    const numbers = Array.from({ length: 60 }, (_, index) => index + 1);

    // The first call is full when the 51st tile asks for one that it already has.
    await Promise.all(
      numbers
        .toSpliced(50, 0, 43)
        .map(async (number) =>
          resolve({ kind: "pullRequest", key: `marsh/tracker#${number}` }),
        ),
    );

    expect(calls).toStrictEqual([50, 10]);
  });

  it("shares a limit of four with the design check where a replica lacks their cards", async () => {
    const { api, queryClient } = await createPageServices();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let reading = 0;
    let most = 0;

    const items = Array.from({ length: 10 }, (_, index) => ({
      id: `PLAT-${index + 1}`,
      status: "proposed",
      hasChoices: true,
    }));

    answerWithoutCards();
    server.use(
      http.get("*/api/v1/decisions", () =>
        HttpResponse.json({ items, nextCursor: null }),
      ),
      http.get(/\/api\/v1\/(?:decisions|issues)\/./u, async () => {
        reading += 1;
        most = Math.max(most, reading);
        await held;
        reading -= 1;

        return problem(404, "No.");
      }),
    );

    // Every tile has its own resolver.
    const tile = async (kind: "issue" | "pullRequest", key: string) =>
      apiRefResolver(api, queryClient)({ kind, key });

    const { signal } = new AbortController();
    const check = fetchDesignProposals(api, "PLAT-12", signal, true);

    await vi.waitFor(() => {
      expect(reading).toBe(4);
    });
    const tiles = Promise.all(items.map(async ({ id }) => tile("issue", id)));

    // The first is in the tiles' call. Once the second is back, they have asked for their records.
    await tile("pullRequest", "marsh/tracker#43");
    await tile("pullRequest", "marsh/tracker#43");
    release();

    await expect(tiles).resolves.toStrictEqual(items.map(() => null));
    await expect(check).resolves.toStrictEqual({
      approvals: [],
      incomplete: true,
    });
    expect(most).toBe(4);
  });

  it("does not wait for a design check that has failed", async () => {
    const { api, auth, queryClient } = await createPageServices();

    const items = Array.from({ length: 12 }, (_, index) => ({
      id: `D-${index}`,
      status: "proposed",
      hasChoices: true,
    }));

    answerWithoutCards();
    server.use(
      http.get("*/api/v1/decisions", () =>
        HttpResponse.json({ items, nextCursor: null }),
      ),
      http.get("*/api/v1/decisions/:id", () => problem(503, "Unavailable")),
    );
    // Every request asks for a token first, also one that is then not sent.
    const requests = vi.spyOn(auth, "getAccessToken");
    const { signal } = new AbortController();

    await expect(
      fetchDesignProposals(api, "PLAT-12", signal, false),
    ).rejects.toMatchObject({ status: 503 });
    // The tile's record is read after every read that waited before it.
    await apiRefResolver(api, queryClient)({ kind: "issue", key: "PLAT-1" });

    expect(requests.mock.calls.length).toBeLessThan(items.length);
  });

  it("leaves a record that is already loaded as it is", async () => {
    const { api, queryClient } = await createPageServices();
    const issues = issueQuery(api, "PLAT-3");
    const detail = await queryClient.query(issues);
    const resolve = apiRefResolver(api, queryClient);

    await expect(
      resolve({ kind: "issue", key: "PLAT-3" }),
    ).resolves.toMatchObject({ key: "PLAT-3", title: detail.title });
    expect(queryClient.getQueryData(issues.queryKey)).toBe(detail);
  });

  it("reads a loaded decision again where a replica lacks the card that `/me` offered", async () => {
    const { api, queryClient } = await createPageServices();
    const key = "D-00042-PLAT";
    const detail = await queryClient.query(decisionQuery(api, key));

    answerWithoutCards();
    server.use(
      http.get(`*/api/v1/decisions/${key}`, () =>
        HttpResponse.json({ ...detail, title: "Changed" }),
      ),
    );

    await expect(
      apiRefResolver(api, queryClient)({ kind: "decision", key }),
    ).resolves.toMatchObject({ key, title: "Changed" });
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
