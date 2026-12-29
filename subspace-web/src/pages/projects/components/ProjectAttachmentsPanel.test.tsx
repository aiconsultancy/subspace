import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { ProjectAttachment } from "@/integrations/projects/types.ts";
import type { Persona } from "@/mocks/state.ts";

async function filesOf(key: string, persona: Persona = "admin") {
  const user = userEvent.setup();
  const rendered = await renderApp(`/projects/${key}`, { persona });

  const panel = await screen.findByRole("region", { name: /^Files/u });

  return { user, panel, ...rendered };
}

function attachment(name: string): ProjectAttachment {
  const id = "00000000-0000-4000-8000-0000000b0001";

  return {
    id,
    reference: "ATT-AAAAAAAAQACAAAAAAAsAAQ",
    projectId: "00000000-0000-4000-8000-000000000001",
    fileName: name,
    contentType: "text/markdown",
    sizeBytes: 5,
    sha256: "0".repeat(64),
    url: `/api/v1/projects/PLAT/attachments/${id}/content`,
    uploadedBy: {
      userId: "00000000-0000-4000-8000-000000000002",
      displayName: "Example person",
      username: null,
      isFormerMember: false,
      kind: "human",
      agent: null,
    },
    createdAt: "2026-03-02T09:00:00.000Z",
    removal: "available",
  };
}

describe("a project's files", () => {
  it("shows the files as tiles that open the viewer, with Add files for editors", async () => {
    const { panel, container } = await filesOf("PLAT");

    await expect(
      within(panel).findByRole("button", { name: /^platform-brief\.md/u }),
    ).resolves.toHaveAttribute("aria-haspopup", "dialog");
    expect(
      within(panel).getByRole("button", { name: "Add files" }),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps its heading at the third level on the overview", async () => {
    const { panel } = await filesOf("PLAT");

    expect(
      within(panel).getByRole("heading", { level: 3, name: /^Files/u }),
    ).toBeVisible();
  });

  it("lets viewers read and copy references, but not add or delete", async () => {
    const { panel } = await filesOf("PLAT", "viewer");

    await within(panel).findByRole("button", { name: /^platform-brief\.md/u });
    expect(
      within(panel).getByRole("button", {
        name: "Copy reference for platform-brief.md",
      }),
    ).toBeVisible();
    expect(
      within(panel).queryByRole("button", { name: "Add files" }),
    ).toBeNull();
    expect(
      within(panel).queryByRole("button", { name: "Delete platform-brief.md" }),
    ).toBeNull();
  });

  it("copies a file's short reference for a chat", async () => {
    const { user, panel } = await filesOf("PLAT");

    await user.click(
      await within(panel).findByRole("button", {
        name: "Copy reference for platform-brief.md",
      }),
    );

    await expect(globalThis.navigator.clipboard.readText()).resolves.toMatch(
      /^ATT-[A-Za-z0-9_-]{22}$/u,
    );
  });

  it("adds a file and shows it once it lands", async () => {
    const added = attachment("notes.md");
    const listed: ProjectAttachment[] = [];

    server.use(
      http.post("*/api/v1/projects/PLAT/attachments", () => {
        listed.push(added);

        return HttpResponse.json(added, { status: 201 });
      }),
      http.get("*/api/v1/projects/PLAT/attachments", () =>
        HttpResponse.json({ items: listed, nextCursor: null }),
      ),
    );

    const { user, panel } = await filesOf("PLAT");

    await user.upload(
      within(panel).getByLabelText("Add files"),
      new File(["bytes"], "notes.md", { type: "text/markdown" }),
    );

    await expect(
      within(panel).findByRole("button", { name: /^notes\.md/u }),
    ).resolves.toHaveAttribute("aria-haspopup", "dialog");
  });

  it("deletes a file after asking, and keeps it when the person changes their mind", async () => {
    const { user, panel } = await filesOf("PLAT");

    const remove = await within(panel).findByRole("button", {
      name: "Delete platform-brief.md",
    });

    remove.focus();
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("button", { name: "Keep file" }));
    expect(
      within(panel).getByRole("button", { name: /^platform-brief\.md/u }),
    ).toBeVisible();
    await waitFor(() => {
      expect(remove).toHaveFocus();
    });

    await user.keyboard("{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Delete file" }),
    );

    await waitFor(() => {
      expect(
        within(panel).queryByRole("button", { name: /^platform-brief\.md/u }),
      ).toBeNull();
    });
    // The button that asked is gone, so focus stays with the files.
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("keeps the question open until a failed delete settles, then returns focus", async () => {
    const { promise: held, resolve: fail } = Promise.withResolvers<void>();

    server.use(
      http.delete(
        "*/api/v1/projects/PLAT/attachments/:attachment",
        async () => {
          await held;

          return HttpResponse.json({ detail: "Failed." }, { status: 500 });
        },
      ),
    );

    const { user, panel } = await filesOf("PLAT");

    const remove = await within(panel).findByRole("button", {
      name: "Delete platform-brief.md",
    });

    remove.focus();
    await user.keyboard("{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Delete file" }),
    );

    // Still asking while the delete runs.
    expect(screen.getByRole("alertdialog")).toBeVisible();

    fail();

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    await waitFor(() => {
      expect(remove).toHaveFocus();
    });
    expect(
      within(panel).getByRole("button", { name: /^platform-brief\.md/u }),
    ).toBeVisible();
  });

  it("says when the files did not load, with Try again", async () => {
    server.use(
      http.get("*/api/v1/projects/PLAT/attachments", () =>
        HttpResponse.json({ detail: "Failed." }, { status: 500 }),
      ),
    );

    const { panel } = await filesOf("PLAT");

    await expect(
      within(panel).findByText("The files did not load."),
    ).resolves.toBeVisible();
    expect(
      within(panel).getByRole("button", { name: "Try again" }),
    ).toBeVisible();
  });
});
