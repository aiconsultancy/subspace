import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { decisionId } from "@/mocks/fixtures/decision-seeds.ts";
import { ActivityList } from "@/pages/issues/components/conversation/ActivityList.tsx";
import { openSession } from "@/test/live-session.ts";
import { answerCalls } from "@/test/reference-cards.ts";
import { renderWithProviders } from "@/test/render.tsx";

import { Markdown, RefText } from "./index.ts";

const name = "D-00012-MOB";

const logged = {
  id: "1",
  actorName: "Ada Kim",
  agent: false,
  text: "logged a decision",
  decision: { id: decisionId(112), action: "logged" },
  pullRequest: null,
  at: "2026-12-01T10:00:00Z",
};

describe("live reference tiles", () => {
  it.each([
    {
      text: "plain text",
      content: <RefText text={`See ${name}.`} />,
      without: `See ${name}.`,
    },
    {
      text: "Markdown",
      content: <Markdown source={`See ${name}.`} />,
      without: `See ${name}.`,
    },
    {
      text: "activity",
      content: <ActivityList lines={[logged]} more={false} />,
      without: "Ada Kim logged a decision",
    },
  ])(
    "follow a decision whose project nothing else in the $text names",
    async ({ content, without }) => {
      const { stream: live, ...services } = await openSession([]);

      answerCalls({ title: "Shown" });
      renderWithProviders(content, services);

      await screen.findByRole("link", { name });
      // The API sends a decision's events only to those who watch its project.
      // The stream opens again for it, and the tiles are read once more then.
      await waitFor(() => {
        expect(live.watched()).toStrictEqual(["MOB"]);
        expect(services.queryClient.isFetching()).toBe(0);
      });
      answerCalls({ title: null });
      act(() => {
        live.decisionChanged(decisionId(112), name);
      });

      await waitFor(() => {
        expect(screen.queryByRole("link", { name })).toBeNull();
      });
      expect(document.body).toHaveTextContent(without);
    },
  );
});
