import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { countRequests } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { answerWithoutCards } from "@/test/reference-cards.ts";
import { createPageServices } from "@/test/services.ts";

import { fetchDesignProposals } from "./api.ts";

import type { DecisionPage } from "./types.ts";

const issue = issueIdOf("PLAT-12");

/** Lists eight proposals for the issue, the last of which approves its design. */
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

  const details = { all: 0, open: 0, most: 0 };

  const isDetail = ({ url }: Request) =>
    /\/api\/v1\/decisions\/./u.test(new URL(url).pathname);

  server.events.on("request:start", ({ request }) => {
    if (!isDetail(request)) return;
    details.all += 1;
    details.open += 1;
    details.most = Math.max(details.most, details.open);
  });
  server.events.on("response:mocked", ({ request }) => {
    if (isDetail(request)) details.open -= 1;
  });

  return { cards, details, ids: items.map(({ id }) => id) };
}

describe("fetchDesignProposals", () => {
  it.each([
    {
      name: "cards",
      cards: true,
      answer: () => {},
      calls: 1,
      details: 0,
    },
    {
      name: "details",
      cards: false,
      answer: answerWithoutCards,
      calls: 0,
      details: 8,
    },
    {
      name: "details, where a replica lacks the cards that `/me` offered",
      cards: true,
      answer: answerWithoutCards,
      calls: 1,
      details: 8,
    },
    {
      name: "the cards that came, and details for the three others",
      cards: true,
      answer: (ids: readonly string[]) => {
        answerWithoutCards(ids.slice(-3));
      },
      calls: 1,
      details: 3,
    },
  ])("finds the design approval from $name", async (expected) => {
    const { api } = await createPageServices();
    const reads = await proposals();

    expected.answer(reads.ids);
    const { signal } = new AbortController();

    await expect(
      fetchDesignProposals(api, issue, signal, expected.cards),
    ).resolves.toMatchObject({
      incomplete: false,
      approvals: [{ identifier: "D-00041-PLAT", target: { issueId: issue } }],
    });
    expect(reads.cards()).toBe(expected.calls);
    expect(reads.details.all).toBe(expected.details);
    expect(reads.details.most).toBeLessThanOrEqual(4);
  });

  /** One proposal has no card, and its detail fails with this status. */
  async function readWithout(status: number) {
    const { api } = await createPageServices();
    const { ids } = await proposals();
    const [id = ""] = ids;

    answerWithoutCards([id]);
    server.use(
      http.get(`*/api/v1/decisions/${id}`, () =>
        HttpResponse.json({}, { status }),
      ),
    );

    return fetchDesignProposals(api, issue, new AbortController().signal, true);
  }

  it.each([403, 404])(
    "says that it could not check a decision that the person cannot open (%i)",
    async (status) => {
      await expect(readWithout(status)).resolves.toMatchObject({
        incomplete: true,
        approvals: [{ identifier: "D-00041-PLAT" }],
      });
    },
  );

  it.each([429, 500, 503])(
    "fails when a decision could not be read, so that the last approvals stay (%i)",
    async (status) => {
      await expect(readWithout(status)).rejects.toMatchObject({ status });
    },
  );
});
