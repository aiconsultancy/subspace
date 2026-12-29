import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { architectureId, launchGuideId } from "@/mocks/fixtures/documents.ts";
import {
  briefPath,
  linkElsewhere,
  openDetails,
  panelNamed,
  publishElsewhere,
} from "@/test/linked-documents.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const architecture = `/projects/PLAT/documents/${architectureId}`;
const uses = "*/api/v1/documents/:reference/references";
const sentence = "The home decides who can read and edit this document.";

async function names(list: "Issues" | "Projects") {
  const panel = await panelNamed("Details");

  return within(await panel.findByRole("list", { name: list }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);
}

describe("a document's details", () => {
  it("shows its home and everything that links to it, projects first", async () => {
    const { container } = await renderApp(briefPath);
    await openDetails();

    await expect(names("Projects")).resolves.toStrictEqual([
      "MOB · Mobile app",
      "WEB · Customer portal",
    ]);
    // An issue's state comes with the issue, after the list.
    await waitFor(async () => {
      await expect(names("Issues")).resolves.toStrictEqual([
        "In progressWEB-1 Self-service billing",
        "In progressWEB-3 Let customers change plan without contacting support",
        "In progressWEB-10 Usage customers can follow",
        "TodoWEB-19 Move the first 1,000 customers to the new Billing pages",
        "DoneWEB-24 Compare three ways to take card paymentsArchived",
      ]);
    });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("links to the home, the projects and the issues", async () => {
    await renderApp(briefPath);
    await openDetails();

    const panel = await panelNamed("Details");
    const home = within(panel.getByRole("definition"));

    await expect(
      home.findByRole("link", { name: "WEB · Customer portal" }),
    ).resolves.toHaveAttribute("href", "/projects/WEB");
    expect(panel.getByText(sentence)).toBeVisible();
    await expect(
      panel.findByRole("link", { name: "MOB · Mobile app" }),
    ).resolves.toHaveAttribute("href", "/projects/MOB");
    expect(panel.getByRole("link", { name: /WEB-19/u })).toHaveAttribute(
      "href",
      "/issues/WEB-19",
    );
    expect(panel.getByRole("heading", { name: "Used in 7" })).toBeVisible();
  });

  it("counts only what the person can open", async () => {
    await renderApp(briefPath, { persona: "viewer" });
    await openDetails();

    await expect(names("Projects")).resolves.toStrictEqual([
      "WEB · Customer portal",
    ]);
    expect(screen.getByRole("heading", { name: "Used in 6" })).toBeVisible();
  });

  it("names an initiative home, and says when nothing links to the document", async () => {
    server.use(
      http.get(uses, () =>
        HttpResponse.json({ items: [], nextCursor: null, totalCount: 0 }),
      ),
    );
    await renderApp(`/documents/${launchGuideId}`);
    await openDetails();

    const panel = await panelNamed("Details");

    expect(
      panel.getByRole("link", { name: "Platform launch initiative" }),
    ).toHaveAttribute(
      "href",
      "/projects?initiative=00000000-0000-4000-8000-000000000101",
    );
    await expect(
      panel.findByText("No project or issue links to this document."),
    ).resolves.toBeVisible();
  });

  it("shows a long list in steps", async () => {
    server.use(
      http.get(uses, () =>
        HttpResponse.json({
          items: Array.from({ length: 12 }, (_, index) => ({
            target: { kind: "issue", id: `issue-${String(index)}` },
            label: `PLAT-${String(index + 50)}: Step ${String(index + 1)}: the next one`,
            archived: false,
            project: null,
          })),
          nextCursor: null,
          totalCount: 12,
        }),
      ),
    );
    await renderApp(architecture);
    await openDetails();
    await expect(names("Issues")).resolves.toHaveLength(10);

    await userEvent.click(
      (await panelNamed("Details")).getByRole("button", { name: "Show more" }),
    );

    const all = await names("Issues");

    expect(all).toHaveLength(12);
    expect(all.at(-1)).toBe("PLAT-61 Step 12: the next one");
  });

  it("says the list did not load, and reads it again", async () => {
    server.use(http.get(uses, () => new HttpResponse(null, { status: 500 })));
    await renderApp(briefPath);
    await openDetails();

    const panel = await panelNamed("Details");

    await expect(
      panel.findByText("This list did not load."),
    ).resolves.toBeVisible();

    server.resetHandlers();
    await userEvent.click(panel.getByRole("button", { name: "Try again" }));
    await expect(names("Projects")).resolves.toHaveLength(2);
  });

  it("shows a link and a revision that someone else made", async () => {
    const { live } = await renderLive(architecture);

    await openDetails();

    await expect(names("Issues")).resolves.toHaveLength(3);

    // The stream opens again once it knows every project to watch.
    await waitFor(() => {
      expect(live.watched()).toContain("MOB");
    });
    await linkElsewhere("MOB-1", architectureId);

    const reads = countRequests(
      server.events,
      `/api/v1/documents/${architectureId}/references`,
    );

    act(() => {
      live.change("MOB", "fixture", "MOB-1", "commentCreated");
    });
    act(() => {
      live.change("MOB", "fixture", "MOB-1", "issueUpdated");
    });
    await waitFor(async () => {
      await expect(names("Issues")).resolves.toHaveLength(4);
    });
    // A comment leaves the links as they are.
    expect(reads()).toBe(1);

    await publishElsewhere("Platform API design");
    act(() => {
      live.documentChanged(architectureId);
    });
    await expect(
      screen.findByRole("article", { name: "Platform API design" }),
    ).resolves.toBeVisible();
  });
});
