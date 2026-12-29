import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { supportPageIds, webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import { changeAnswer, server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const architecture =
  "/projects/plat/documents/00000000-0000-4000-8000-000000000901";

describe("a project document", () => {
  it("shows the document with its trail and tab title", async () => {
    const { container } = await renderApp(architecture);

    await expect(
      screen.findByRole("article", { name: "Platform API architecture" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "Platform API architecture",
      }),
    ).toBeVisible();
    expect(
      within(screen.getByRole("navigation", { name: "Breadcrumb" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toStrictEqual(["PLAT · Platform API", "Platform API architecture"]);
    await waitFor(() => {
      expect(document.title).toBe("Platform API architecture · Subspace");
    });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("marks only the document as the current page in the trail", async () => {
    await renderApp(architecture.replace("plat", "PLAT"));

    const trail = await screen.findByRole("navigation", { name: "Breadcrumb" });

    expect(
      within(trail).getByRole("link", { name: "PLAT · Platform API" }),
    ).not.toHaveAttribute("aria-current");
    expect(
      within(trail).getByText("Platform API architecture"),
    ).toHaveAttribute("aria-current", "page");
  });

  it("says an archived document is archived", async () => {
    await renderApp(
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000903",
    );

    await expect(
      screen.findByText("This document is archived."),
    ).resolves.toBeVisible();
  });

  it("unarchives a document, which can then be edited", async () => {
    await renderApp(
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000903",
      { persona: "admin" },
    );
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Unarchive" }));
    // A toast is in the page, hidden, just before it shows.
    await waitFor(() => {
      expect(
        screen.getByText(
          "“Old onboarding notes” unarchived. It is back at the top level.",
        ),
      ).toBeVisible();
    });
    await expect(
      screen.findByRole("button", { name: "Edit document" }),
    ).resolves.toBeVisible();
    expect(screen.queryByText("This document is archived.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Unarchive" })).toBeNull();
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("offers no Unarchive to someone who may not archive", async () => {
    await renderApp(
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000903",
      { persona: "contributor" },
    );
    await screen.findByText("This document is archived.");
    expect(screen.queryByRole("button", { name: "Unarchive" })).toBeNull();
  });

  it("says an empty document is empty", async () => {
    const id = "00000000-0000-4000-8000-000000000904";

    await changeAnswer(`/documents/${id}`, () => ({ content: "" }));
    await renderApp(`/projects/MOB/documents/${id}`);

    await expect(
      screen.findByText("This document is empty."),
    ).resolves.toBeVisible();
  });

  it("tells a viewer what they can do", async () => {
    await renderApp(architecture, { persona: "viewer" });

    await expect(
      screen.findByText("You can view Platform API."),
    ).resolves.toBeVisible();
  });

  it("does not show a document outside the viewer's initiatives", async () => {
    await renderApp(
      "/projects/MOB/documents/00000000-0000-4000-8000-000000000904",
      { persona: "viewer" },
    );

    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "Document" }),
    ).toBeVisible();
  });

  it("keeps a 403 as not allowed", async () => {
    server.use(
      http.get("*/api/v1/documents/:documentId", () =>
        HttpResponse.json({ detail: "No." }, { status: 403 }),
      ),
    );
    await renderApp(architecture);

    await expect(
      screen.findByRole("heading", { name: "Not allowed" }),
    ).resolves.toBeVisible();
  });

  it("stops showing a cached document once it is not found", async () => {
    const { services } = await renderApp(architecture);

    await screen.findByRole("article", { name: "Platform API architecture" });
    await waitFor(() => {
      expect(document.title).toBe("Platform API architecture · Subspace");
    });
    server.use(
      http.get("*/api/v1/documents/:documentId", () =>
        HttpResponse.json({ detail: "No." }, { status: 404 }),
      ),
    );
    await services.queryClient.invalidateQueries();

    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("article", { name: "Platform API architecture" }),
    ).toBeNull();
    await waitFor(() => {
      expect(document.title).toBe("Document · Subspace");
    });
  });

  it("says when the document did not load, and tries again", async () => {
    const user = userEvent.setup();

    for (const _attempt of [1, 2, 3])
      failNext({ status: 503, path: "/documents/0000", method: "GET" });

    await renderApp(architecture);

    await expect(
      screen.findByText(
        "Subspace is briefly unavailable. Try again in a moment.",
      ),
    ).resolves.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("article", { name: "Platform API architecture" }),
    ).resolves.toBeVisible();
  });

  it("shows a skeleton while the document loads", async () => {
    server.use(
      http.get("*/api/v1/documents/:documentId", async () => {
        await delay("infinite");

        return HttpResponse.json({});
      }),
    );
    await renderApp(architecture);

    await expect(
      screen.findByText("Loading the document"),
    ).resolves.toBeInTheDocument();
  });
});

describe("the path above a project document's title", () => {
  const { partMonth, sum } = supportPageIds;

  async function findPath() {
    const trail = await screen.findByRole("navigation", { name: "Breadcrumb" });

    await screen.findByRole("article");

    return within(trail)
      .getAllByRole("listitem")
      .map((item) => [
        item.textContent,
        within(item).queryByRole("link")?.getAttribute("href") ?? null,
      ]);
  }

  it("leads from the home through each page above, and keeps the way back to Documents", async () => {
    await renderApp(`/projects/WEB/documents/${sum}?catalogueProject=WEB`);
    await expect(findPath()).resolves.toStrictEqual([
      ["WEB · Customer portal", "/projects/WEB"],
      [
        "Billing questions: a guide for support",
        `/projects/WEB/documents/${webDocumentIds.supportGuide}?catalogueProject=WEB`,
      ],
      [
        "Part-month charges",
        `/projects/WEB/documents/${partMonth}?catalogueProject=WEB`,
      ],
      ["How the sum is worked out", null],
    ]);
  });

  it("starts at the project that is its home, whichever project it was opened in", async () => {
    replace(partMonth, { linkedProjectKeys: ["MOB"] });
    await renderApp(`/projects/MOB/documents/${partMonth}`);
    await expect(findPath()).resolves.toStrictEqual([
      ["WEB · Customer portal", "/projects/WEB"],
      [
        "Billing questions: a guide for support",
        `/projects/WEB/documents/${webDocumentIds.supportGuide}`,
      ],
      ["Part-month charges", null],
    ]);
  });

  it.each([
    {
      start: "the initiative that is its home",
      home: { kind: "initiative", id: "launch", name: "Platform launch" },
      first: ["Platform launch initiative", "/projects?initiative=launch"],
    },
    {
      start: "the name of a home that the person can't open",
      home: { kind: "project", id: "payments", name: "Payments" },
      first: ["Payments", null],
    },
    {
      start: "the project it was opened in when it has no home",
      home: null,
      first: ["WEB", "/projects/WEB"],
    },
  ] as const)("starts at $start", async ({ home, first }) => {
    await changeAnswer(`/documents/${partMonth}`, () => ({ home }));
    await renderApp(`/projects/WEB/documents/${partMonth}`);
    await expect(findPath()).resolves.toStrictEqual([
      first,
      [
        "Billing questions: a guide for support",
        `/projects/WEB/documents/${webDocumentIds.supportGuide}`,
      ],
      ["Part-month charges", null],
    ]);
  });
});

describe("project document revision history", () => {
  it("reads a selected revision with its author and date, and returns to the latest", async () => {
    const user = userEvent.setup();
    await renderApp(`${architecture}?revision=2`);

    const article = await screen.findByRole("article", {
      name: "Platform API architecture draft",
    });

    expect(article).toHaveTextContent(
      "The design for billing exports is still open.",
    );
    await expect(
      screen.findByText(/Revision 2 of 3 · Rui Barros/u),
    ).resolves.toHaveTextContent("26 Nov 2026");

    await user.click(screen.getByRole("button", { name: "Details" }));

    const history = within(
      screen.getByRole("complementary", { name: "Revisions" }),
    );

    expect(history.getByRole("link", { name: "Revision 2" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    await user.click(history.getByRole("link", { name: "Revision 1" }));
    await expect(
      screen.findByText(/Revision 1 of 3 · Author unavailable/u),
    ).resolves.toHaveTextContent("20 Nov 2026");
    await user.click(
      screen.getByRole("link", { name: "Read revision 3, the latest" }),
    );
    await expect(
      screen.findByRole("article", { name: "Platform API architecture" }),
    ).resolves.toBeVisible();
  });

  it("keeps the list of revisions beside the one that it opens", async () => {
    const user = userEvent.setup();
    await renderApp(architecture);
    await user.click(await screen.findByRole("button", { name: "Details" }));

    const revision = async () =>
      screen.findByRole("link", { name: "Revision 1" });

    await user.click(await revision());
    await screen.findByText(/Revision 1 of 3/u);
    await expect(revision()).resolves.toHaveAttribute("aria-current", "page");
  });

  it("says when a revision is unavailable and hides the current document body", async () => {
    await renderApp(`${architecture}?revision=9`);

    await expect(
      screen.findByRole("heading", { name: "Revision 9 isn’t available" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("link", { name: "Read revision 3, the latest" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("article", { name: "Platform API architecture" }),
    ).toBeNull();
  });

  it("clears a selected snapshot when its read is refused", async () => {
    const { services } = await renderApp(`${architecture}?revision=2`);
    await screen.findByRole("article", {
      name: "Platform API architecture draft",
    });

    server.use(
      http.get("*/api/v1/documents/:documentId/revisions/2", () =>
        HttpResponse.json({}, { status: 403 }),
      ),
    );
    await services.queryClient.invalidateQueries();

    await expect(
      screen.findByRole("heading", { name: "Not allowed" }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
  });
});
