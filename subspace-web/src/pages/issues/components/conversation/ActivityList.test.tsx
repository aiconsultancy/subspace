import { within } from "@testing-library/react";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { describeActivity } from "@/pages/issues/activity.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderWithProviders } from "@/test/render.tsx";

import { ActivityList } from "./ActivityList.tsx";

import type { ActivityPage } from "@/integrations/issues/types.ts";

describe("issue activity links", () => {
  it("links only the pull request words when the activity identifies a pull request", async () => {
    const at = "2026-11-28T12:00:00Z";

    const entry = {
      kind: "pull-request.linked",
      actor: {
        type: "integration",
        label: "GitHub",
        person: null,
        userId: null,
      },
      occurredAt: at,
      displayAt: at,
      comment: null,
    } as const;

    server.use(
      http.get("*/api/v1/issues/PLAT-31/activity", () =>
        HttpResponse.json({
          items: [
            {
              ...entry,
              id: "00000000-0000-4000-8000-000000000601",
              data: { repository: "example-org/example-repo", number: 42 },
            },
            {
              ...entry,
              id: "00000000-0000-4000-8000-000000000602",
              data: {},
            },
            {
              ...entry,
              kind: "pull-request.updated",
              id: "00000000-0000-4000-8000-000000000603",
              data: { repository: "example-org/example-repo", number: 43 },
            },
            {
              ...entry,
              kind: "pull-request.unlinked",
              id: "00000000-0000-4000-8000-000000000604",
              data: { repository: "example-org/../example-repo", number: 44 },
            },
            {
              ...entry,
              kind: "pull-request.unlinked",
              id: "00000000-0000-4000-8000-000000000605",
              data: { repository: "example-org/another-repo", number: 45 },
            },
          ],
          nextCursor: null,
          references: { decisions: [] },
        }),
      ),
    );

    const { body } = await call<ActivityPage>("/issues/PLAT-31/activity");

    const lines = describeActivity(body.items, { issueType: "issue" });

    const { container } = renderWithProviders(
      <ActivityList lines={lines} more={false} />,
    );

    const link = within(container).getByRole("link", {
      name: "pull request #42 in example-org/example-repo",
    });

    expect(link).toMatchObject({
      href: "https://github.com/example-org/example-repo/pull/42",
      target: "_blank",
      rel: "noopener noreferrer",
    });
    expect(link).toHaveTextContent("pull request");
    expect(
      within(container)
        .getAllByRole("link")
        .map((item) => item.getAttribute("href")),
    ).toStrictEqual([
      "https://github.com/example-org/example-repo/pull/42",
      "https://github.com/example-org/example-repo/pull/43",
      "https://github.com/example-org/another-repo/pull/45",
    ]);
    expect(
      within(container).getAllByText(/^GitHub: (?:un)?linked a pull request$/u),
    ).toHaveLength(2);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
