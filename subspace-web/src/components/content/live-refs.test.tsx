import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { identityQuery } from "@/integrations/identity/queries.ts";
import { decisionId } from "@/mocks/fixtures/decision-seeds.ts";
import { ActivityList } from "@/pages/issues/components/conversation/ActivityList.tsx";
import { liveTestTransport } from "@/test/live-transport.ts";
import { answerCalls } from "@/test/reference-cards.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { Markdown, RefText } from "./index.ts";

const name = "D-00012-MOB";

const logged = {
  id: "1",
  actorName: "Ada Kim",
  agent: false,
  text: "logged",
  decision: { id: decisionId(12), key: name },
  pullRequest: null,
  at: "2026-12-01T10:00:00Z",
};

describe("live reference tiles", () => {
  it.each([
    { text: "plain text", content: <RefText text={`See ${name}.`} /> },
    { text: "Markdown", content: <Markdown source={`See ${name}.`} /> },
    {
      text: "activity",
      content: <ActivityList lines={[logged]} more={false} />,
    },
  ])(
    "follow a decision whose project nothing else in the $text names",
    async ({ content }) => {
      const live = liveTestTransport();
      const services = createTestServices({ transport: live.transport });

      await signInAs(services);
      await services.queryClient.query(identityQuery(services.api));
      answerCalls({ title: "Shown" }, { title: null });
      services.live.start();
      renderWithProviders(content, services);

      await screen.findByRole("link", { name });
      // The API sends a decision's events only to those who watch its project.
      await waitFor(() => {
        expect(live.watched()).toStrictEqual(["MOB"]);
      });
      act(() => {
        live.decisionChanged();
      });

      await waitFor(() => {
        expect(screen.queryByRole("link", { name })).toBeNull();
      });
    },
  );
});
