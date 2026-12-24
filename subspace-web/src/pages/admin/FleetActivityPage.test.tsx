import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

describe("Fleet activity", () => {
  it("lists and filters repository checkout activity for the selected fleet", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/admin/fleet-activity");
    await expect(
      screen.findByRole("list", { name: "Fleet events" }),
    ).resolves.toHaveTextContent("GitHub denied read access.");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Outcome" }),
      "ready",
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
    expect(screen.getByRole("combobox", { name: "Outcome" })).toHaveValue("");
    const repository = screen.getByRole("textbox", { name: "Repository" });
    expect(repository).toHaveValue("");
    await user.type(repository, "example/draft");
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("textbox", { name: "Repository" })).toHaveValue("");
  });

  it("restores shared filters and returns to them after clearing on the selected fleet", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp(
      `/admin/fleet-activity?fleet=${trainingFleet.id}&kind=repository.checkout&outcome=failed&repository=Example%2FProject`,
    );

    const fleet = await screen.findByRole("combobox", { name: "Fleet" });
    expect(fleet).toHaveValue(trainingFleet.id);
    expect(screen.getByRole("combobox", { name: "Event type" })).toHaveValue(
      "repository.checkout",
    );
    expect(screen.getByRole("combobox", { name: "Outcome" })).toHaveValue(
      "failed",
    );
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
    await screen.findByDisplayValue("example/project");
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
      " Example/PROJECT ",
    );
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      expect(router.state.location.search.repository).toBe("example/project");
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
    expect(subjects).toStrictEqual(["example/project"]);
    await waitFor(() => {
      expect(screen.getAllByRole("option")[0]).toHaveTextContent(
        "Training fleet",
      );
    });
    expect(screen.getByRole("combobox", { name: "Fleet" })).toHaveValue(
      exampleFleet.id,
    );
  });
});
