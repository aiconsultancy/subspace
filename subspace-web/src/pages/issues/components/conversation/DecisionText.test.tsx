import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { answerCalls, readDecision } from "@/test/reference-cards.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createPageServices } from "@/test/services.ts";

import { DecisionText } from "./DecisionText.tsx";

describe("what happened to a decision", () => {
  it("names a decision from its card, which it alone reads by ID", async () => {
    const { id, identifier } = await readDecision("/decisions/D-00025-WEB");
    const { calls } = answerCalls({ title: "Shown" });

    const inFull = [id, identifier].map((reference) =>
      countRequests(server.events, `/api/v1/decisions/${reference}`),
    );

    const services = await createPageServices();

    renderWithProviders(
      <DecisionText
        decision={{ id, action: "logged" }}
        text="logged a decision"
      />,
      services,
    );
    await screen.findByRole("link", { name: identifier });

    expect(document.body).toHaveTextContent(`logged ${identifier}`);
    expect(calls).toStrictEqual([[id]]);
    expect(inFull.map((count) => count())).toStrictEqual([0, 0]);

    const readers = services.queryClient
      .getQueryCache()
      .findAll({ predicate: ({ queryHash }) => queryHash.includes(id) })
      .map((query) => query.getObserversCount());

    expect(readers).toStrictEqual([1]);
  });
});
