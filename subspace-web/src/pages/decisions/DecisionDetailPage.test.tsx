import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

async function opened(
  path: string,
  options: Parameters<typeof renderApp>[1] = {},
) {
  const rendered = await renderApp(path, options);

  await screen.findByRole("heading", { level: 2 });

  return { user: userEvent.setup(), ...rendered };
}

function answerSection() {
  return screen.getByRole("region", { name: "Your answer" });
}

describe("a decision", () => {
  describe("reading", () => {
    it("stops showing a cached decision and its controls once it is gone", async () => {
      const { services } = await opened("/decisions/D-00042-PLAT");

      server.use(
        http.get("*/api/v1/decisions/:id", () =>
          HttpResponse.json({ detail: "Not found." }, { status: 404 }),
        ),
      );
      await services.queryClient.invalidateQueries();

      await expect(
        screen.findByRole("heading", { name: "Decision not found" }),
      ).resolves.toBeVisible();
      expect(
        screen.queryByRole("heading", {
          level: 2,
          name: "Rotate agent API tokens every 30 days",
        }),
      ).toBeNull();
      expect(screen.queryByRole("region", { name: "Your answer" })).toBeNull();
    });

    it("shows nothing cached for a decision reopened after access changed", async () => {
      const { router, services } = await opened("/decisions/D-00042-PLAT");

      const heading = {
        level: 2,
        name: "Rotate agent API tokens every 30 days",
      };

      expect(screen.getByRole("heading", heading)).toBeVisible();
      await router.navigate({ to: "/issues" });

      // Access changes while the page is closed, and the read is refused.
      services.live.announceAccessChanged();

      const read = holdRefusal("*/api/v1/decisions/:id", 404);

      await router.navigate({ href: "/decisions/D-00042-PLAT" });
      await read.started;

      expect(screen.queryByRole("heading", heading)).toBeNull();
      expect(screen.queryByRole("region", { name: "Your answer" })).toBeNull();

      read.release();
      await expect(
        screen.findByRole("heading", { name: "Decision not found" }),
      ).resolves.toBeVisible();
    });

    it("shows a proposal with its options, properties and actions", async () => {
      const { container } = await opened("/decisions/D-00042-PLAT");

      expect(
        screen.getByRole("heading", {
          level: 2,
          name: "Rotate agent API tokens every 30 days",
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("radio", { name: /Expire after 30 days/u }),
      ).toBeChecked();
      expect(screen.getByLabelText("Comment (optional)")).toBeVisible();
      expect(
        within(
          screen.getByRole("complementary", { name: "Decision properties" }),
        ).getAllByRole("button"),
      ).toHaveLength(3);
      await expect(axe(container)).resolves.toHaveNoViolations();
    });

    it("finds a decision by its ID in any case", async () => {
      await opened("/decisions/d-00042-plat");

      expect(
        screen.getByRole("navigation", { name: "Breadcrumb" }),
      ).toHaveTextContent("Decisions/D-00042-PLAT");
    });

    it("shows an accepted decision's outcome, evidence and history", async () => {
      const { container } = await opened("/decisions/D-00038-PLAT");
      const outcome = screen.getByRole("region", { name: "Outcome" });

      expect(
        within(outcome).getByText("Agreed. Index by project and time."),
      ).toBeVisible();
      expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute(
        "rel",
        "noopener noreferrer",
      );
      await expect(
        screen.findByText("Changed status and notes"),
      ).resolves.toBeVisible();
      expect(
        within(
          screen.getByRole("complementary", { name: "Decision properties" }),
        ).getByText("Open to eligible people"),
      ).toBeVisible();
      await expect(axe(container)).resolves.toHaveNoViolations();
    });

    it("says which decision replaced a superseded one", async () => {
      await opened("/decisions/D-00031-PLAT");

      expect(screen.getByText("This decision was superseded.")).toBeVisible();
      expect(
        screen.getAllByRole("link", { name: "D-00038-PLAT" }),
      ).toHaveLength(2);
      expect(screen.getByRole("region", { name: "Outcome" })).toHaveTextContent(
        /Supersededby Ada Kimon 30 Oct 2026/u,
      );
    });

    it("names the approval's document revision as one reference", async () => {
      await opened("/decisions/D-00041-PLAT");

      expect(screen.getByText("Any can approve")).toBeVisible();
      expect(screen.getByText("Rui Barros")).toBeVisible();
      const line = within(answerSection()).getByText(/^Design approval for/u);

      expect(line).toHaveTextContent(
        "Design approval for PLAT-DOC-4 revision 5.",
      );
      await expect(
        within(line).findByRole("link", { name: /PLAT-DOC-4 revision 5/u }),
      ).resolves.toBeVisible();
    });

    it("says when a decision is missing", async () => {
      const { container } = await renderApp("/decisions/D-09999-PLAT");

      await expect(
        screen.findByRole("heading", { name: "Decision not found" }),
      ).resolves.toBeVisible();
      expect(
        screen.getByRole("link", { name: "All decisions" }),
      ).toHaveAttribute("href", "/decisions?status=all");
      await expect(axe(container)).resolves.toHaveNoViolations();
    });

    it("is read-only for a viewer", async () => {
      const { container } = await opened("/decisions/D-00042-PLAT", {
        persona: "viewer",
      });

      await expect(
        within(answerSection()).findByText(
          "You can read this decision. Answering it needs contributor access to Platform API.",
        ),
      ).resolves.toBeVisible();
      expect(screen.getByText("You can view Platform API.")).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Change assignment" }),
      ).not.toBeInTheDocument();
      await expect(axe(container)).resolves.toHaveNoViolations();
    });

    it("says who is to answer a proposal assigned to someone else", async () => {
      await opened("/decisions/D-00040-PLAT", { persona: "contributor" });

      await expect(
        within(answerSection()).findByText("Awaiting an answer from Ada Kim."),
      ).resolves.toBeVisible();
    });
  });

  describe("answering", () => {
    it("answers with an option and shows the person's outcome", async () => {
      const { user } = await opened("/decisions/D-00042-PLAT");

      await user.click(
        screen.getByRole("radio", { name: /Rotate on demand only/u }),
      );
      await user.type(screen.getByLabelText("Comment (optional)"), "Fine.");
      await user.click(screen.getByRole("button", { name: "Answer" }));

      const heading = await screen.findByRole("heading", {
        name: "You answered: Rotate on demand only",
      });

      expect(heading).toHaveFocus();
      expect(
        screen.getByText("You answered: Rotate on demand only", {
          selector: "output",
        }),
      ).toBeInTheDocument();
      expect(screen.getByText("Fine.")).toBeVisible();
    });

    it("asks for notes an option requires", async () => {
      const { user } = await opened("/decisions/D-00042-PLAT");

      await user.click(
        screen.getByRole("radio", { name: /Expire after 7 days/u }),
      );
      await user.click(screen.getByRole("button", { name: "Answer" }));

      const notes = screen.getByLabelText("Comment (required to answer)");

      expect(notes).toHaveAccessibleDescription(/Add notes for this option\./u);
      expect(notes).toHaveFocus();
    });

    it("keeps the draft and warns when the decision changed meanwhile", async () => {
      const { user } = await opened("/decisions/D-00042-PLAT");

      failNext({
        status: 409,
        path: "/decisions/D-00042-PLAT/status",
        method: "PUT",
      });
      await user.type(screen.getByLabelText("Comment (optional)"), "Draft");
      await user.click(screen.getByRole("button", { name: "Answer" }));

      await expect(
        within(answerSection()).findByText(
          "This decision changed while you were answering. Check it, then answer again.",
        ),
      ).resolves.toBeVisible();
      expect(screen.getByLabelText("Comment (optional)")).toHaveValue("Draft");
    });

    it("shows a refusal above the form", async () => {
      const { user } = await opened("/decisions/D-00042-PLAT");

      failNext({
        status: 403,
        path: "/decisions/D-00042-PLAT/status",
        method: "PUT",
      });
      await user.click(screen.getByRole("button", { name: "Reject" }));

      await expect(
        within(answerSection()).findByText(
          "You do not have permission to do that.",
        ),
      ).resolves.toBeVisible();
    });

    it("shows the API's message by the buttons", async () => {
      const { user } = await opened("/decisions/D-00040-PLAT");

      failNext({
        status: 422,
        path: "/decisions/D-00040-PLAT/status",
        method: "PUT",
      });
      await user.click(screen.getByRole("button", { name: "Accept" }));

      await expect(
        within(answerSection()).findByRole("alert"),
      ).resolves.toHaveTextContent("Enter a title.");
    });

    it("asks what should change on an approval", async () => {
      const { user } = await opened("/decisions/D-00041-PLAT");

      expect(
        screen.queryByRole("button", { name: "Reject" }),
      ).not.toBeInTheDocument();
      await user.click(screen.getByRole("radio", { name: /Ask for changes/u }));
      await user.click(screen.getByRole("button", { name: "Answer" }));

      expect(
        screen.getByLabelText("What should change? (required)"),
      ).toHaveAccessibleDescription(/Say what should change\./u);

      await user.type(
        screen.getByLabelText("What should change? (required)"),
        "Bigger buttons.",
      );
      await user.click(screen.getByRole("button", { name: "Answer" }));
      await expect(
        screen.findByRole("heading", { name: "You asked for changes" }),
      ).resolves.toHaveFocus();
    });
  });
});
