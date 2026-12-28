import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { architectureId, launchGuideId } from "@/mocks/fixtures/documents.ts";
import {
  checklistId,
  linkElsewhere,
  linkedTitles,
  panelNamed,
  publishElsewhere,
} from "@/test/linked-documents.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const launchGuide = "Launch guide for teams that move to the new platform";
const changes = { name: /^(?:Link documents|Unlink)/u };

describe("an issue's documents", () => {
  it("lists each with its type, home, revision and date", async () => {
    const { container } = await renderApp("/issues/PLAT-12");

    await expect(linkedTitles()).resolves.toHaveLength(3);

    const panel = await panelNamed(/^Documents\s*3$/u);

    expect(
      panel.getAllByRole("listitem").map((row) => row.textContent),
    ).toStrictEqual([
      `${launchGuide}RunbookPlatform launch initiative, revision 1, 1 Dec 2026Unlink`,
      "Old onboarding notesPLAT · Platform API, revision 2, 15 Nov 2026 · ArchivedUnlink",
      "Platform API architectureArchitecturePLAT · Platform API, revision 3, 2 Dec 2026Unlink",
    ]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("opens a project's document in its project, and an initiative's by its ID", async () => {
    await renderApp("/issues/PLAT-12");

    const panel = await panelNamed(/^Documents\s*3$/u);

    expect(
      panel.getByRole("link", { name: "Platform API architecture" }),
    ).toHaveAttribute("href", `/projects/PLAT/documents/${architectureId}`);
    expect(panel.getByRole("link", { name: launchGuide })).toHaveAttribute(
      "href",
      `/documents/${launchGuideId}`,
    );
  });

  it("shows a viewer the documents without a way to change them", async () => {
    await renderApp("/issues/PLAT-12", { persona: "viewer" });

    await expect(linkedTitles()).resolves.toHaveLength(3);
    expect(screen.queryByRole("button", changes)).toBeNull();
  });

  it("is not there for a viewer when nothing is linked", async () => {
    await renderApp("/issues/PLAT-10", { persona: "viewer" });
    await screen.findByRole("heading", { name: "Properties" });

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Documents" })).toBeNull();
    });
  });

  it("offers no change on an archived issue", async () => {
    await renderApp("/issues/PLAT-41");

    await expect(linkedTitles()).resolves.toStrictEqual([
      "Platform API architecture",
    ]);
    expect(screen.queryByRole("button", changes)).toBeNull();
  });

  it("says the list did not load, and reads it again", async () => {
    server.use(
      http.get(
        "*/api/v1/document-references/issue/:issue",
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    await renderApp("/issues/PLAT-12");

    const panel = await panelNamed("Documents");

    await expect(
      panel.findByText("The documents did not load."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("button", changes)).toBeNull();

    server.resetHandlers();
    await userEvent.click(panel.getByRole("button", { name: "Try again" }));
    await expect(linkedTitles()).resolves.toHaveLength(3);
  });

  it("unlinks a document at once and keeps the focus in the section", async () => {
    await renderApp("/issues/PLAT-12");
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Unlink Old onboarding notes",
      }),
    );

    await expect(
      screen.findByRole("heading", { name: /^Documents\s*2$/u }),
    ).resolves.toHaveFocus();
    await expect(linkedTitles()).resolves.toStrictEqual([
      launchGuide,
      "Platform API architecture",
    ]);
  });

  it("explains a conflict, reads the issue again and then unlinks", async () => {
    await renderApp("/issues/PLAT-12");

    const unlink = await screen.findByRole("button", {
      name: "Unlink Old onboarding notes",
    });

    await linkElsewhere("PLAT-12", checklistId);
    await userEvent.click(unlink);
    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this issue. Check the list, then try again.",
    );
    await expect(linkedTitles()).resolves.toHaveLength(4);

    await userEvent.click(unlink);
    await expect(
      screen.findByRole("heading", { name: /^Documents\s*3$/u }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a link and a revision that someone else made", async () => {
    const { live } = await renderLive("/issues/PLAT-10");

    await screen.findByText("No documents are linked to this issue.");
    // The stream opens again once it knows every project to watch.
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    await linkElsewhere("PLAT-10", architectureId);
    act(() => {
      live.change("PLAT", "fixture", "PLAT-10");
    });
    await expect(screen.findByText(/, revision 3,/u)).resolves.toBeVisible();

    await publishElsewhere("Platform API design");
    act(() => {
      live.documentChanged(architectureId);
    });
    await expect(screen.findByText(/, revision 4,/u)).resolves.toBeVisible();
    await expect(linkedTitles()).resolves.toStrictEqual([
      "Platform API design",
    ]);
  });
});
