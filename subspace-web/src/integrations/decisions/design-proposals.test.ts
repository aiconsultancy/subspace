import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { countRequests } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { createPageServices } from "@/test/services.ts";

import { fetchDesignProposals } from "./api.ts";

import type { DecisionPage } from "./types.ts";

const issue = issueIdOf("PLAT-12");

/** Lists eight proposals for the issue, one of which approves its design. */
async function proposals() {
  const { body } = await call<DecisionPage>("/decisions?limit=50");

  const isApproval = (item: { identifier: string }) =>
    item.identifier === "D-00041-PLAT";

  const items = [
    ...body.items.filter((item) => !isApproval(item)).slice(0, 7),
    ...body.items.filter((item) => isApproval(item)),
  ].map((item) => ({ ...item, status: "proposed", hasChoices: true }));

  server.use(
    http.get("*/api/v1/decisions", () =>
      HttpResponse.json({ items, nextCursor: null }),
    ),
  );

  const cards = countRequests(server.events, "/api/v1/resolve");

  const details = items.map(({ id }) =>
    countRequests(server.events, `/api/v1/decisions/${id}`),
  );

  return {
    cards,
    details: () => details.reduce((sum, count) => sum + count(), 0),
  };
}

describe("fetchDesignProposals", () => {
  it.each([
    { cards: true, calls: 1, details: 0 },
    { cards: false, calls: 0, details: 8 },
  ])("finds the design approval (cards: $cards)", async (expected) => {
    const { api } = await createPageServices();
    const reads = await proposals();
    const { signal } = new AbortController();

    await expect(
      fetchDesignProposals(api, issue, signal, expected.cards),
    ).resolves.toMatchObject({
      incomplete: false,
      approvals: [{ identifier: "D-00041-PLAT", target: { issueId: issue } }],
    });
    expect(reads.cards()).toBe(expected.calls);
    expect(reads.details()).toBe(expected.details);
  });
});
