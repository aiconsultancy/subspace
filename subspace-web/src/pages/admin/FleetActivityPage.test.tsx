import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

function mockActivityPages() {
  const actorId = "00000000-0000-4000-8000-000000000042";

  const entry = {
    actorId,
    actorName: null,
    occurredAt: "2026-01-02T03:04:05.000Z",
    kind: "repository.checkout",
    outcome: "ready",
    subject: null,
  };

  server.use(
    http.get("*/api/v1/fleets/:fleetId/activity", ({ request }) => {
      const older = new URL(request.url).searchParams.has("cursor");

      return HttpResponse.json({
        items: (older ? ["Older", "Oldest"] : ["Latest"]).map((summary) => ({
          ...entry,
          id: crypto.randomUUID(),
          summary,
        })),
        nextCursor: older ? null : "more",
      });
    }),
  );

  return actorId;
}

/** One failure, older than a success. */
function mockFailure() {
  server.use(
    http.get("*/api/v1/fleets/:fleetId/activity", ({ request }) => {
      const outcome = new URL(request.url).searchParams.get("outcome");

      return HttpResponse.json({
        items: ["ready", "failed"]
          .filter((entry) => outcome === null || outcome === entry)
          .map((entry) => ({
            id: crypto.randomUUID(),
            actorId: "00000000-0000-4000-8000-000000000042",
            actorName: null,
            occurredAt: "2026-01-02T03:04:05.000Z",
            kind: "repository.checkout",
            outcome: entry,
            subject: null,
            summary: `Checkout: ${entry}.`,
          })),
        nextCursor: null,
      });
    }),
  );
}

/** The choice of outcome, and with it what shows. */
function outcome() {
  return screen.getByRole("combobox", { name: "Outcome" });
}

const onlyFailed = /^Showing failed activity only/u;

describe("Fleet activity", () => {
  it("opens on failures from Fleet access and shows the rest in one step", async () => {
    const user = userEvent.setup();
    mockFailure();
    const { container } = await renderApp("/admin/fleet-access");
    await user.click(
      await screen.findByRole("link", { name: "Fleet activity" }),
    );
    await screen.findByText("Checkout: failed.");
    expect(outcome()).toHaveDisplayValue("Failed");
    expect(screen.getByText(onlyFailed)).toBeVisible();
    expect(screen.queryByText("Checkout: ready.")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.selectOptions(outcome(), "All outcomes");
    await screen.findByText("Checkout: ready.");
    expect(screen.queryByText(onlyFailed)).toBeNull();
  });

  it("says that nothing failed, but not when other filters hide it", async () => {
    server.use(
      http.get("*/api/v1/fleets/:fleetId/activity", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await renderApp("/admin/fleet-activity?outcome=failed");
    await screen.findByText("No failed activity.");
    await userEvent
      .setup()
      .selectOptions(
        screen.getByRole("combobox", { name: "Event type" }),
        "repository.checkout",
      );
    await expect(
      screen.findByText("No activity matches these filters."),
    ).resolves.toBeVisible();
    expect(screen.queryByText("No failed activity.")).toBeNull();
  });

  it("offers no choice of outcome without a fleet", async () => {
    server.use(
      http.get("*/api/v1/fleets", () => HttpResponse.json({ items: [] })),
    );
    await renderApp("/admin/fleet-activity?outcome=failed");
    await screen.findByText("No fleets are registered.");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText(onlyFailed)).toBeNull();
  });

  it("lists and filters repository checkout activity for the selected fleet", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/admin/fleet-activity");
    await expect(
      screen.findByRole("list", { name: "Fleet events" }),
    ).resolves.toHaveTextContent("GitHub denied read access.");
    await user.selectOptions(outcome(), "waiting");
    await waitFor(() => {
      expect(
        within(screen.getByRole("list", { name: "Fleet events" })).getByRole(
          "listitem",
        ),
      ).toHaveTextContent("Waiting · Repository checkout");
    });
    await user.type(
      screen.getByRole("textbox", { name: "Repository" }),
      "marsh/portal{Enter}",
    );
    await expect(
      screen.findByText("No activity matches these filters."),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows unfiltered events for invalid links and clears an unapplied draft", async () => {
    const user = userEvent.setup();
    await renderApp(
      `/admin/fleet-activity?kind=unknown&outcome=constructor&repository=${"x".repeat(161)}`,
    );
    await screen.findByText("GitHub denied read access.");
    expect(screen.getByRole("combobox", { name: "Event type" })).toHaveValue(
      "",
    );
    expect(outcome()).toHaveDisplayValue("All outcomes");
    const repository = screen.getByRole("textbox", { name: "Repository" });
    expect(repository).toHaveValue("");
    await user.type(repository, "example/draft");
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("textbox", { name: "Repository" })).toHaveValue("");
  });

  it("restores shared filters and returns to them after clearing on the selected fleet", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp(
      `/admin/fleet-activity?fleet=${trainingFleet.id}&kind=repository.checkout&outcome=failed&repository=Marsh%2FStatus-Page`,
    );

    const fleet = await screen.findByRole("combobox", { name: "Fleet" });
    expect(fleet).toHaveValue(trainingFleet.id);
    expect(screen.getByRole("combobox", { name: "Event type" })).toHaveValue(
      "repository.checkout",
    );
    expect(outcome()).toHaveDisplayValue("Failed");
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => {
      expect(router.state.location.searchStr).toBe(
        `?fleet=${trainingFleet.id}`,
      );
    });
    expect(screen.getByRole("textbox", { name: "Repository" })).toHaveValue("");
    expect(fleet).toHaveValue(trainingFleet.id);
    act(() => {
      router.history.back();
    });
    await screen.findByDisplayValue("marsh/status-page");
  });

  it("does not substitute a different fleet for an unavailable link or history entry", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/admin/fleet-activity?fleet=removed");
    const fleet = await screen.findByRole("combobox", { name: "Fleet" });
    expect(fleet).toHaveValue("");
    await screen.findByRole("option", { name: /Fleet unavailable/u });
    await user.selectOptions(fleet, exampleFleet.id);
    await screen.findByText("GitHub denied read access.");
    expect(router.state.location.search.fleet).toBe(exampleFleet.id);
    act(() => {
      router.history.back();
    });
    await waitFor(() => {
      expect(fleet).toHaveValue("");
      expect(screen.queryByText("GitHub denied read access.")).toBeNull();
    });
  });

  it("refreshes the directory and filtered events without switching fleets", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/admin/fleet-activity");
    await screen.findByText("GitHub denied read access.");
    await user.type(
      screen.getByRole("textbox", { name: "Repository" }),
      " Marsh/STATUS-PAGE ",
    );
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      expect(router.state.location.search.repository).toBe("marsh/status-page");
    });
    const subjects: (string | null)[] = [];
    server.use(
      http.get("*/api/v1/fleets", () =>
        HttpResponse.json({ items: [trainingFleet, exampleFleet] }),
      ),
      http.get("*/api/v1/fleets/:fleetId/activity", ({ request }) => {
        subjects.push(new URL(request.url).searchParams.get("subject"));

        return HttpResponse.json({ items: [] });
      }),
    );
    const refresh = screen.getByRole("button", { name: "Refresh" });
    await waitFor(() => {
      expect(refresh).toBeEnabled();
    });
    await user.click(refresh);
    await screen.findByText("No activity matches these filters.");
    expect(subjects).toStrictEqual(["marsh/status-page"]);
    await waitFor(() => {
      expect(screen.getAllByRole("option")[0]).toHaveTextContent(
        "Training fleet",
      );
    });
    expect(screen.getByRole("combobox", { name: "Fleet" })).toHaveValue(
      exampleFleet.id,
    );
  });

  it("uses a subject link and keeps repository canonical when changing filters", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp(
      "/admin/fleet-activity?subject=%20MARSH%2FStatus-Page%20",
    );

    await screen.findByText("GitHub denied read access.");
    expect(screen.getByRole("textbox", { name: "Repository" })).toHaveValue(
      "marsh/status-page",
    );
    await user.selectOptions(outcome(), "failed");
    await waitFor(() => {
      expect(router.state.location.search.repository).toBe("marsh/status-page");
      expect(router.state.location.searchStr).not.toContain("subject");
    });
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Repository" })).toHaveValue(
        "",
      );
    });
  });

  it.each([
    ["marsh%2FSTATUS-PAGE", "marsh/status-page"],
    ["", ""],
    ["bad%00name", ""],
  ])(
    "prefers an explicit repository %s to subject",
    async (value, expected) => {
      await renderApp(
        "/admin/fleet-activity?subject=other%2Fproject&repository=" + value,
      );
      await screen.findByText("GitHub denied read access.");
      expect(screen.getByRole("textbox", { name: "Repository" })).toHaveValue(
        expected,
      );
    },
  );

  it("shows an actor ID without a name and focuses the first older event", async () => {
    const user = userEvent.setup();
    const actorId = mockActivityPages();

    await renderApp("/admin/fleet-activity");
    await screen.findByText(actorId);
    const more = screen.getByRole("button", { name: "Load older activity" });
    more.focus();
    await user.keyboard("{Enter}");
    await screen.findByText("Older");
    await waitFor(() => {
      expect(screen.getByText("Older").closest("li")).toHaveFocus();
    });
  });
});
