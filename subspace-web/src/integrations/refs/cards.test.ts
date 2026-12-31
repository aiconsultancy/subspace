import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  answerCalls,
  answerWithoutCards,
  readDecision,
  withoutReferenceCards,
} from "@/test/reference-cards.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { PathParams } from "msw";
import type { IssueDetail } from "@/integrations/issues/types.ts";

const paths = [
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((number) => `issues/PLAT-${number}`),
  ...[31, 32, 33, 34, 35, 36, 37, 38].map(
    (number) => `decisions/D-000${number}-PLAT`,
  ),
  "documents/PLAT-DOC-2",
  "documents/PLAT-DOC-4",
];

const keys = paths.map((path) => path.replace(/^.*\//u, ""));

/** An older API answers this one with a card too. */
const pull = "marsh/tracker#43";

/** Opens an issue whose description mentions 20 records and a pull request, and counts how they are read. */
async function openIssue() {
  const { body } = await call<IssueDetail>("/issues/PLAT-12");

  server.use(
    http.get("*/api/v1/issues/PLAT-12", () =>
      HttpResponse.json({ ...body, description: [...keys, pull].join(", ") }),
    ),
  );
  const calls: ReadonlySet<string>[] = [];

  server.use(
    http.post<PathParams, { references: string[] }>(
      "*/api/v1/resolve",
      async ({ request }) => {
        const { references } = await request.clone().json();

        calls.push(new Set(references));

        return undefined;
      },
    ),
  );

  const inFull = paths.map((path) =>
    countRequests(server.events, `/api/v1/${path}`),
  );

  const { services } = await renderLive("/issues/PLAT-12");

  await waitFor(() => {
    for (const name of [...keys, pull])
      expect(screen.getAllByRole("link", { name })).not.toHaveLength(0);
  });

  return { services, calls, inFull: inFull.map((count) => count()) };
}

describe("reference cards", { timeout: 30_000 }, () => {
  it("reads the 20 records an issue mentions in one call and none in full", async () => {
    const { calls, inFull, services } = await openIssue();

    expect(inFull).toStrictEqual(keys.map(() => 0));
    // The description asks for all of them together. What loads after it may make two more calls.
    expect(
      calls.filter((call) => [...keys, pull].every((key) => call.has(key))),
    ).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(3);
    // A card has less than its record, so the record's own page must still read it.
    expect(
      services.queryClient.getQueryData(issueKeys.detail("PLAT-3")),
    ).toBeUndefined();
  });

  it("shows a decision that the activity logged from its card by ID", async () => {
    // Nothing else on the page names this one.
    const { id, identifier } = await readDecision("/decisions/D-00025-WEB");
    const { calls } = answerCalls({ title: "Shown" });

    const inFull = [id, identifier].map((reference) =>
      countRequests(server.events, `/api/v1/decisions/${reference}`),
    );

    const { services } = await renderLive("/issues/WEB-3");

    await screen.findByRole("link", { name: identifier });

    expect(calls.flat()).toContain(id);
    expect(calls.flat()).not.toContain(identifier);
    expect(inFull.map((count) => count())).toStrictEqual([0, 0]);

    const readers = services.queryClient
      .getQueryCache()
      .findAll({ predicate: ({ queryHash }) => queryHash.includes(id) })
      .map((query) => query.getObserversCount());

    // Only its own line, so that the card does not sort all the lines again.
    expect(readers).toStrictEqual([1]);
  });

  it("shows the same tiles from an API without cards", async () => {
    await withoutReferenceCards();
    const { inFull } = await openIssue();

    expect(inFull).not.toContain(0);
  });

  it("shows the same tiles from a replica without the cards that `/me` offered", async () => {
    answerWithoutCards();
    const { inFull } = await openIssue();

    expect(inFull).not.toContain(0);
  });
});
