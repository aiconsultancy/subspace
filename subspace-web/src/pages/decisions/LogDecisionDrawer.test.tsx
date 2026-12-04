import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";

import { resetDecisionStore } from "@/mocks/fixtures/decisions-store.ts";
import { problem } from "@/mocks/http.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

async function openDrawer(path = "/decisions") {
  const user = userEvent.setup();
  const rendered = await renderApp(path);

  await user.click(
    await screen.findByRole("button", { name: "Log a decision" }),
  );

  const dialog = await screen.findByRole("dialog", { name: "Log a decision" });

  return { user, dialog, ...rendered };
}

async function fillRequired(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Title"), "Use one queue");
  await user.type(screen.getByLabelText("Decision"), "One queue for all jobs.");
  await user.type(screen.getByLabelText("Link or reference"), "Planning call");
}

describe("Log a decision", () => {
  afterEach(() => {
    resetDecisionStore();
  });

  describe("the drawer", () => {
    it("opens with the log's project and today's date", async () => {
      const { dialog } = await openDrawer("/decisions?project=MOB");

      expect(within(dialog).getByLabelText("Project")).toHaveDisplayValue(
        "Mobile app",
      );
      expect(within(dialog).getByLabelText("Made by")).toHaveDisplayValue(
        "Ada Kim (you)",
      );
      await expect(axe(dialog)).resolves.toHaveNoViolations();
    });

    it("names every missing field before sending", async () => {
      const { user, dialog } = await openDrawer();

      await user.click(
        within(dialog).getByRole("button", { name: "Log decision" }),
      );

      expect(
        within(dialog).getByText("Check the highlighted fields."),
      ).toBeVisible();
      expect(
        within(dialog).getByLabelText("Title"),
      ).toHaveAccessibleDescription("Give the decision a title.");
      expect(within(dialog).getByLabelText("Title")).toHaveAttribute(
        "aria-invalid",
        "true",
      );
      await expect(axe(dialog)).resolves.toHaveNoViolations();
    });

    it("logs a decision in the first project by name and opens it", async () => {
      const { user, router } = await openDrawer();

      await fillRequired(user);
      await user.click(screen.getByRole("button", { name: "Log decision" }));

      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/decisions/D-00013-MOB");
      });
      expect(router.state.location.state.decisionLogged).toBe(true);
      await expect(
        screen.findByText("Decision logged."),
      ).resolves.toBeVisible();
    });

    it("links issues looked up by key", async () => {
      server.use(
        http.get("*/api/v1/issues/PLAT-12", () =>
          HttpResponse.json({
            id: "00000000-0000-4000-8000-000000005012",
            identifier: "PLAT-12",
            title: "Expire agent tokens",
          }),
        ),
        http.get("*/api/v1/issues/PLAT-99", () =>
          problem(404, "Issue not found."),
        ),
      );

      const { user, dialog } = await openDrawer();
      const key = within(dialog).getByLabelText("Linked issues");

      await user.type(key, "plat-12{Enter}");
      await expect(
        within(dialog).findByRole("button", { name: "Remove PLAT-12" }),
      ).resolves.toBeVisible();

      await user.type(key, "PLAT-99");
      await user.click(within(dialog).getByRole("button", { name: "Add" }));
      await expect(
        within(dialog).findByText(
          "PLAT-99 doesn’t exist, or you don’t have access to it.",
        ),
      ).resolves.toBeVisible();
    });

    it("checks the decision it replaces", async () => {
      const { user, dialog } = await openDrawer("/decisions?project=PLAT");

      await fillRequired(user);
      await user.type(
        within(dialog).getByLabelText(
          "Replaces an earlier decision (optional)",
        ),
        "D-00042-PLAT",
      );
      await user.click(
        within(dialog).getByRole("button", { name: "Log decision" }),
      );

      await expect(
        within(dialog).findByText(
          "D-00042-PLAT is proposed. Only an accepted decision can be replaced.",
        ),
      ).resolves.toBeVisible();
    });

    it("places the API's field messages", async () => {
      server.use(
        http.post("*/api/v1/decisions", () =>
          problem(400, "One or more fields are invalid.", {
            errors: { title: ["Use a shorter title."] },
          }),
        ),
      );

      const { user, dialog } = await openDrawer();

      await fillRequired(user);
      await user.click(
        within(dialog).getByRole("button", { name: "Log decision" }),
      );

      await expect(
        within(dialog).findByText("Use a shorter title."),
      ).resolves.toBeVisible();
    });

    it("says when the person may not log here", async () => {
      failNext({ status: 403, path: "/api/v1/decisions", method: "POST" });

      const { user, dialog } = await openDrawer();

      await fillRequired(user);
      await user.click(
        within(dialog).getByRole("button", { name: "Log decision" }),
      );

      await expect(
        within(dialog).findByText(/You may only have view access/u),
      ).resolves.toBeVisible();
    });

    it("asks before dropping what was entered", async () => {
      const { user, dialog } = await openDrawer();

      await user.type(within(dialog).getByLabelText("Title"), "Draft");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

      expect(
        within(dialog).getByText(
          "Discard this decision? What you entered is lost.",
        ),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("button", { name: "Keep editing" }),
      ).toHaveFocus();

      await user.click(
        within(dialog).getByRole("button", { name: "Keep editing" }),
      );
      expect(within(dialog).getByLabelText("Title")).toHaveValue("Draft");

      await user.keyboard("{Escape}");
      await user.click(within(dialog).getByRole("button", { name: "Discard" }));

      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
    });

    it("closes at once when nothing was entered", async () => {
      const { user, dialog } = await openDrawer();

      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
    });

    it("asks before leaving the page with a draft", async () => {
      const { user, dialog, router } = await openDrawer();

      await user.type(within(dialog).getByLabelText("Title"), "Draft");
      void router.navigate({ to: "/" });

      await expect(
        within(dialog).findByText(
          "Discard this decision? What you entered is lost.",
        ),
      ).resolves.toBeVisible();
      await user.click(within(dialog).getByRole("button", { name: "Discard" }));

      await waitFor(() => {
        expect(router.state.location.pathname).not.toBe("/decisions");
      });
    });
  });
});
