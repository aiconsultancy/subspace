import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { findReadable, toDetail } from "@/mocks/handlers/decisions-store.ts";
import { problem } from "@/mocks/http.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

async function opened(path = "/decisions/D-00042-PLAT") {
  const rendered = await renderApp(path);

  await screen.findByRole("heading", { level: 2 });

  return { user: userEvent.setup(), ...rendered };
}

/** D-00042-PLAT as the mock answers it. */
function proposalDetail() {
  const record = findReadable("D-00042-PLAT");

  if (!record) throw new Error("No fixture D-00042-PLAT");

  return toDetail(record);
}

/**
 * Holds a request back until the returned function runs; the mock answers it.
 * One still held when its test ends fails, so it never reaches the next test.
 */
function held(path: string, method: "get" | "put" = "get") {
  const { promise, resolve } = Promise.withResolvers<Response | undefined>();

  server.use(http[method](path, () => promise));
  onTestFinished(() => {
    resolve(HttpResponse.error());
  });

  return () => {
    resolve(undefined);
  };
}

function aside() {
  return screen.getByRole("complementary", { name: "Decision properties" });
}

describe("the decision lifecycle", () => {
  it("changes the assignment and returns focus to its button", async () => {
    const { user, container } = await opened();

    await user.click(screen.getByRole("button", { name: "Change assignment" }));

    const select = screen.getByLabelText("Assign to");

    expect(select).toHaveFocus();
    await expect(
      within(select).findByRole("option", { name: "Rui Barros" }),
    ).resolves.toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.selectOptions(select, "Rui Barros");
    await user.click(screen.getByRole("button", { name: "Save assignment" }));

    await expect(
      screen.findByRole("button", { name: "Change assignment" }),
    ).resolves.toHaveFocus();
    expect(within(aside()).getByText("Rui Barros")).toBeVisible();
  });

  it("lets go of the assignment while the people still load", async () => {
    held("*/api/v1/users");
    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Change assignment" }));
    expect(
      screen.getByRole("button", { name: "Save assignment" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      screen.getByRole("button", { name: "Change assignment" }),
    ).toHaveFocus();
  });

  it("keeps an editor open with its choice when the decision changed meanwhile", async () => {
    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Change assignment" }));

    const select = screen.getByLabelText("Assign to");

    await within(select).findByRole("option", { name: "Rui Barros" });
    await user.selectOptions(select, "Rui Barros");
    failNext({ status: 409, path: "/decisions/D-00042-PLAT", method: "PUT" });
    await user.click(screen.getByRole("button", { name: "Save assignment" }));

    await expect(
      within(aside()).findByText(
        "This proposal changed while you were editing it. Check it, then try again.",
      ),
    ).resolves.toBeVisible();
    expect(select).toHaveDisplayValue("Rui Barros");

    await user.click(screen.getByRole("button", { name: "Save assignment" }));

    await expect(
      screen.findByRole("button", { name: "Change assignment" }),
    ).resolves.toHaveFocus();
    expect(within(aside()).getByText("Rui Barros")).toBeVisible();
  });

  it("keeps the withdrawal reason when the decision changed meanwhile", async () => {
    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Withdraw proposal" }));

    const reason = screen.getByLabelText("Reason for withdrawal");

    await user.type(reason, "Overtaken.");
    failNext({
      status: 409,
      path: "/decisions/D-00042-PLAT/status",
      method: "PUT",
    });
    await user.click(
      screen.getByRole("button", { name: "Confirm withdrawal" }),
    );

    await expect(
      within(aside()).findByText(
        "This proposal changed while you were editing it. Check it, then try again.",
      ),
    ).resolves.toBeVisible();
    expect(reason).toHaveValue("Overtaken.");

    await user.click(
      screen.getByRole("button", { name: "Confirm withdrawal" }),
    );

    await expect(
      screen.findByRole("heading", { name: "Proposal withdrawn" }),
    ).resolves.toHaveFocus();
  });

  it("asks for a reason, then withdraws the proposal", async () => {
    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Withdraw proposal" }));
    await user.click(
      screen.getByRole("button", { name: "Confirm withdrawal" }),
    );

    const reason = screen.getByLabelText("Reason for withdrawal");

    expect(reason).toHaveAccessibleDescription(
      "Enter a reason for withdrawing this proposal.",
    );

    await user.type(reason, "Overtaken by the new plan.");
    await user.click(
      screen.getByRole("button", { name: "Confirm withdrawal" }),
    );

    await expect(
      screen.findByRole("heading", { name: "Proposal withdrawn" }),
    ).resolves.toHaveFocus();
    expect(screen.getByText("Overtaken by the new plan.")).toBeVisible();
  });

  it.each([
    ["Change assignment", "Assign to", "Rui Barros", "Save assignment"],
    [
      "Set primary issue",
      "Primary issue",
      "PLAT-12 · Issue short-lived API tokens to agents",
      "Save primary issue",
    ],
  ])(
    "neither cancels nor repeats “%s” while it is saved",
    async (open, field, choice, name) => {
      const release = held("*/api/v1/decisions/:id", "put");
      const { user } = await opened();

      await user.click(screen.getByRole("button", { name: open }));

      const select = screen.getByLabelText(field);

      await within(select).findByRole("option", { name: choice });
      await user.selectOptions(select, choice);

      const save = screen.getByRole("button", { name });

      await user.click(save);
      await waitFor(() => {
        expect(save).toBeDisabled();
      });
      expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

      release();
      await waitFor(() => {
        expect(save).not.toBeInTheDocument();
      });
    },
  );

  it("neither cancels nor repeats a withdrawal while it is saved", async () => {
    const release = held("*/api/v1/decisions/:id/status", "put");
    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Withdraw proposal" }));
    await user.type(screen.getByLabelText("Reason for withdrawal"), "Gone.");

    const save = screen.getByRole("button", { name: "Confirm withdrawal" });

    await user.click(save);
    await waitFor(() => {
      expect(save).toBeDisabled();
    });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    release();
    await expect(
      screen.findByRole("heading", { name: "Proposal withdrawn" }),
    ).resolves.toHaveFocus();
  });

  it("shows a field message from the API", async () => {
    server.use(
      http.put("*/api/v1/decisions/:id/status", () =>
        problem(400, "One or more fields are invalid.", {
          errors: {
            withdrawalReason: [
              "Enter a withdrawal reason of up to 2,000 characters.",
            ],
          },
        }),
      ),
    );

    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Withdraw proposal" }));
    await user.type(screen.getByLabelText("Reason for withdrawal"), "Gone.");
    await user.click(
      screen.getByRole("button", { name: "Confirm withdrawal" }),
    );

    await expect(
      screen.findByText("Enter a withdrawal reason of up to 2,000 characters."),
    ).resolves.toBeVisible();
  });

  it("sets a linked primary issue", async () => {
    const { user, container } = await opened();

    await user.click(screen.getByRole("button", { name: "Set primary issue" }));

    const select = screen.getByLabelText("Primary issue");

    expect(select).toHaveFocus();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(
      screen.getByRole("button", { name: "Save primary issue" }),
    );
    expect(screen.getByText("Choose the primary issue.")).toBeVisible();

    await user.selectOptions(
      select,
      "PLAT-12 · Issue short-lived API tokens to agents",
    );
    await user.click(
      screen.getByRole("button", { name: "Save primary issue" }),
    );

    await expect(
      within(aside()).findByRole("link", { name: "PLAT-12" }),
    ).resolves.toBeVisible();
  });

  it("finds another issue to link as primary", async () => {
    server.use(
      http.get("*/api/v1/issues/PLAT-24", () =>
        HttpResponse.json({
          id: "00000000-0000-4000-8000-000000005024",
          identifier: "PLAT-24",
          title: "Rate-limit the token endpoint",
        }),
      ),
    );

    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Set primary issue" }));
    await user.selectOptions(
      screen.getByLabelText("Primary issue"),
      "Link another issue…",
    );

    const key = screen.getByLabelText("Issue key");

    await waitFor(() => {
      expect(key).toHaveFocus();
    });
    await user.type(key, "MOB-4{Enter}");
    expect(
      screen.getByText(
        "MOB-4 is in another project. Choose an issue in Platform API.",
      ),
    ).toBeVisible();

    await user.clear(key);
    await user.type(key, "plat-24{Enter}");
    await expect(
      screen.findByText("Links PLAT-24: Rate-limit the token endpoint"),
    ).resolves.toBeVisible();
  });

  it("saves nothing once cancelled while it looks an issue up", async () => {
    const release = held("*/api/v1/issues/PLAT-24");
    const { user, services } = await opened();
    const { queryClient } = services;

    await user.click(screen.getByRole("button", { name: "Set primary issue" }));
    await user.selectOptions(
      screen.getByLabelText("Primary issue"),
      "Link another issue…",
    );
    await user.type(screen.getByLabelText("Issue key"), "PLAT-24");
    await user.click(
      screen.getByRole("button", { name: "Save primary issue" }),
    );
    await screen.findByRole("button", { name: "Finding…" });
    expect(
      screen.getByRole("button", { name: "Save primary issue" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.getByRole("button", { name: "Set primary issue" }),
    ).toHaveFocus();

    release();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(queryClient.getMutationCache().getAll()).toStrictEqual([]);
  });

  it("offers only listed issues when the decision links more than it lists", async () => {
    server.use(
      http.get("*/api/v1/decisions/:id", () => {
        const detail = proposalDetail();

        return HttpResponse.json({
          ...detail,
          issues: { ...detail.issues, count: 60 },
        });
      }),
    );

    const { user } = await opened();

    await user.click(screen.getByRole("button", { name: "Set primary issue" }));

    const select = screen.getByLabelText("Primary issue");

    expect(
      within(select).queryByRole("option", { name: "Link another issue…" }),
    ).toBeNull();
    expect(
      screen.getByText(
        "This decision links more issues than are listed here, so choose one of the listed issues.",
      ),
    ).toBeVisible();
  });

  it("offers no lifecycle actions to a contributor who may not use them", async () => {
    await renderApp("/decisions/D-00042-PLAT", { persona: "contributor" });

    await screen.findByRole("heading", { level: 2 });
    expect(
      screen.queryByRole("button", { name: "Withdraw proposal" }),
    ).not.toBeInTheDocument();
  });
});
