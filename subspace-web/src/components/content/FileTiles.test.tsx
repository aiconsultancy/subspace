import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";

import { renderContent, sampleTileFiles } from "./content-test-render.tsx";
import { FileTiles } from "./FileTiles.tsx";

const tiles = sampleTileFiles().map((file) => ({ file }));

function tile(name: string) {
  return within(screen.getByRole("list", { name: "Attachments" })).getByRole(
    "button",
    { name: new RegExp(`^${name.replaceAll(".", String.raw`\.`)},`, "u") },
  );
}

describe("FileTiles", () => {
  it("lists each file with its type and size", async () => {
    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);

    // Browsers space the name and summary; jsdom has no layout to do so.
    expect(tile("deployment-notes.txt")).toHaveAccessibleName(
      /^deployment-notes\.txt, ?Text · 255 bytes$/u,
    );
    expect(tile("budget.xlsx")).toHaveAttribute("aria-haspopup", "dialog");
  });

  it("opens the viewer with focus on Close, moves, and returns focus on closing", async () => {
    const user = userEvent.setup();

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);

    const opener = tile("deployment-notes.txt");

    await user.click(opener);

    const dialog = screen.getByRole("dialog", { name: "deployment-notes.txt" });

    expect(within(dialog).getByRole("button", { name: "Close" })).toHaveFocus();
    await expect(
      within(dialog).findByText(/Drain the worker pool\./u),
    ).resolves.toBeVisible();

    await user.keyboard("{ArrowRight}");

    expect(
      screen.getByRole("dialog", { name: "release-plan.md" }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("tabs from Close into the file, then to Previous and Next", async () => {
    const user = userEvent.setup();

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);
    await user.click(tile("deployment-notes.txt"));

    const dialog = screen.getByRole("dialog", { name: "deployment-notes.txt" });

    await within(dialog).findByText(/Drain the worker pool\./u);
    await user.tab();

    expect(
      within(dialog).getByRole("region", { name: "deployment-notes.txt" }),
    ).toHaveFocus();

    await user.tab();

    expect(
      within(dialog).getByRole("button", { name: "Previous" }),
    ).toHaveFocus();
  });

  it("formats Markdown and shows its source on request", async () => {
    const user = userEvent.setup();

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);
    await user.click(tile("release-plan.md"));

    const dialog = screen.getByRole("dialog", { name: "release-plan.md" });

    await expect(
      within(dialog).findByRole("heading", {
        level: 3,
        name: "Release plan",
      }),
    ).resolves.toBeVisible();

    await user.click(
      within(dialog).getByRole("button", { name: "Show source" }),
    );

    expect(within(dialog).getByText(/^# Release plan/u)).toBeVisible();
  });

  it("shows the too-big and unsupported cards without fetching", async () => {
    const user = userEvent.setup();

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);
    await user.click(tile("full-export.xlsx"));

    expect(screen.getByRole("dialog")).toHaveTextContent(
      "This file is too big to preview here.",
    );

    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Next" }));

    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Subspace can't show this type of file.",
    );
  });

  it("says when a file is not available, and tries again", async () => {
    const user = userEvent.setup();
    server.use(
      http.get(
        "*/api/v1/issues/attachments/:id",
        () => problem(404, "Not found."),
        { once: true },
      ),
    );

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);
    await user.click(tile("deployment-notes.txt"));

    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent("deployment-notes.txt didn’t open");
    expect(alert).toHaveTextContent("This file isn’t available.");

    await user.click(within(alert).getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByText(/Drain the worker pool\./u),
    ).resolves.toBeVisible();
  });

  it("says while a file loads", async () => {
    const user = userEvent.setup();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    server.use(
      http.get(
        "*/api/v1/issues/attachments/:id",
        async () => {
          await held;

          return problem(404, "Not found.");
        },
        { once: true },
      ),
    );

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);
    await user.click(tile("deployment-notes.txt"));

    expect(
      within(screen.getByRole("dialog")).getByRole("status"),
    ).toHaveTextContent("Loading deployment-notes.txt…");

    release();

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "deployment-notes.txt didn’t open",
    );
  });

  it("says while it downloads, and shows a failed download until the next move", async () => {
    const user = userEvent.setup();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    server.use(
      http.get(
        "*/api/v1/issues/attachments/:id",
        async () => {
          await held;

          return problem(404, "Not found.");
        },
        { once: true },
      ),
    );

    await renderContent(<FileTiles tiles={tiles} label="Attachments" />);
    await user.click(tile("kick-off.pptx"));

    const dialog = screen.getByRole("dialog", { name: "kick-off.pptx" });

    const headerDownload = within(within(dialog).getByRole("banner")).getByRole(
      "button",
      { name: "Download" },
    );

    await user.click(headerDownload);

    const busy = within(dialog).getAllByRole("button", {
      name: "Downloading…",
    });

    expect(busy).toHaveLength(2);

    for (const button of busy) expect(button).toBeDisabled();

    release();

    const problemLine = await within(dialog).findByRole("alert");

    expect(problemLine).toHaveTextContent(
      "This file isn’t available. It doesn’t exist, or you don’t have access to it.",
    );

    await user.click(within(dialog).getByRole("button", { name: "Previous" }));

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("has no accessibility violations, closed or open", async () => {
    const user = userEvent.setup();

    const { container } = await renderContent(
      <FileTiles tiles={tiles} label="Attachments" />,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(tile("deployment-notes.txt"));
    await screen.findByText(/Drain the worker pool\./u);

    await expect(axe(document.body)).resolves.toHaveNoViolations();
  });
});
