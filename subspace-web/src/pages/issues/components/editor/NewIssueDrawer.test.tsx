import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

/** Puts text in a field in one go: typing key by key is slow in jsdom. */
async function fill(
  user: ReturnType<typeof userEvent.setup>,
  field: HTMLElement,
  text: string,
) {
  await user.click(field);
  await user.paste(text);
}

async function openDrawer(path = "/issues?project=PLAT") {
  const user = userEvent.setup();
  const rendered = await renderApp(path);

  await screen.findByText("Live updates for the web app");
  await user.click(screen.getByRole("button", { name: "New issue" }));

  const drawer = await screen.findByRole("dialog", { name: "New issue" });

  return { user, drawer, ...rendered };
}

describe("the New issue drawer", () => {
  it("opens on the page's project with the title focused", async () => {
    const { drawer } = await openDrawer();

    expect(
      within(drawer).getByRole("combobox", { name: "Project" }),
    ).toHaveDisplayValue(/^PLAT · /u);
    expect(
      within(drawer).getByRole("textbox", { name: "Title" }),
    ).toHaveFocus();
    await expect(axe(drawer)).resolves.toHaveNoViolations();
  });

  it("checks the required fields and focuses the first one missing", async () => {
    const { user, drawer } = await openDrawer();

    await user.click(
      within(drawer).getByRole("button", { name: "Create issue" }),
    );

    const title = within(drawer).getByRole("textbox", { name: "Title" });

    expect(title).toHaveFocus();
    expect(title).toHaveAccessibleDescription(/Enter a title\./u);
    expect(
      within(drawer).getByText(
        "Enter a summary: the problem, then the change.",
      ),
    ).toBeInTheDocument();
  });

  it("creates the issue and opens it", async () => {
    const { user, drawer, router } = await openDrawer();

    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Title" }),
      "Show who is typing",
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Summary" }),
      "People can't tell a reply is coming. Show who is typing.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Create issue" }),
    );

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/issues/PLAT-42");
    });
  });

  it("hides Tracker and State when the new issue is a tracker", async () => {
    const { user, drawer } = await openDrawer();

    expect(
      within(drawer).getByRole("combobox", { name: "State" }),
    ).toBeInTheDocument();
    await user.click(within(drawer).getByRole("radio", { name: /^Tracker/u }));

    expect(
      within(drawer).queryByRole("combobox", { name: "State" }),
    ).not.toBeInTheDocument();
    expect(
      within(drawer).queryByRole("combobox", { name: "Tracker" }),
    ).not.toBeInTheDocument();
  });

  it("keeps what was typed when the server refuses it", async () => {
    const { user, drawer } = await openDrawer();

    failNext({ status: 422, path: "/issues", method: "POST" });
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Title" }),
      "A title",
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Summary" }),
      "A summary.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Create issue" }),
    );

    await expect(
      within(drawer).findByText("Check the highlighted fields."),
    ).resolves.toBeInTheDocument();
    expect(within(drawer).getByRole("textbox", { name: "Title" })).toHaveValue(
      "A title",
    );
  });

  it("does not create an issue twice when only its answer was lost", async () => {
    const { user, drawer } = await openDrawer();

    const detail =
      "PLAT-42 was saved, but it could not be read back. Open it instead of sending this again.";

    server.use(
      http.post("*/api/v1/issues", () =>
        HttpResponse.json(
          { type: "urn:subspace:problem:saved-not-read", status: 500, detail },
          { status: 500 },
        ),
      ),
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Title" }),
      "A title",
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Summary" }),
      "A summary.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Create issue" }),
    );

    await expect(
      within(drawer).findByText(detail),
    ).resolves.toBeInTheDocument();
    expect(
      within(drawer).getByRole("button", { name: "Create issue" }),
    ).toBeDisabled();
  });

  it("opens a new issue whose answer was lost, after one send", async () => {
    const { user, drawer } = await openDrawer();

    let sent = 0;

    server.use(
      http.post("*/api/v1/issues", () => {
        sent += 1;

        return HttpResponse.json(
          {
            type: "urn:subspace:problem:saved-not-read",
            status: 500,
            detail: "PLAT-31 was saved.",
            savedIssue: "PLAT-31",
          },
          { status: 500 },
        );
      }),
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Title" }),
      "A title",
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Summary" }),
      "A summary.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Create issue" }),
    );

    await expect(
      screen.findByRole("heading", {
        level: 2,
        name: "Stream issue changes to the web app over server-sent events",
      }),
    ).resolves.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(sent).toBe(1);
  });

  it("says why when the person may not create issues there", async () => {
    const { user, drawer } = await openDrawer();

    failNext({ status: 403, path: "/issues", method: "POST" });
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Title" }),
      "A title",
    );
    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Summary" }),
      "A summary.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Create issue" }),
    );

    await expect(
      within(drawer).findByRole("alert"),
    ).resolves.toBeInTheDocument();
    expect(
      screen.getByRole("dialog", { name: "New issue" }),
    ).toBeInTheDocument();
  });

  it("asks before discarding a filled-in draft, then closes back to its button", async () => {
    const { user, drawer } = await openDrawer();

    await fill(
      user,
      within(drawer).getByRole("textbox", { name: "Title" }),
      "Draft",
    );
    await user.keyboard("{Escape}");

    expect(within(drawer).getByRole("alert")).toHaveTextContent(
      "Discard this issue? What you entered is lost.",
    );

    await user.click(within(drawer).getByRole("button", { name: "Discard" }));

    expect(
      screen.queryByRole("dialog", { name: "New issue" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New issue" })).toHaveFocus();
  });

  it("closes an empty draft on Cancel without asking", async () => {
    const { user, drawer } = await openDrawer();

    await user.click(within(drawer).getByRole("button", { name: "Cancel" }));

    expect(
      screen.queryByRole("dialog", { name: "New issue" }),
    ).not.toBeInTheDocument();
  });
});
