import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import {
  answerDocument,
  checklistId as id,
  issueDocument,
  issueLink,
  linkPrinciples,
  principlesId,
  projectLink,
} from "@/test/document-by-id.ts";
import { call } from "@/test/mock-requests.ts";
import { changeAnswer, server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Services } from "@/app/services.ts";

/** Reads the principles again, as returning to the tab does. */
async function refresh({ queryClient }: Services) {
  await act(async () =>
    queryClient.invalidateQueries({
      queryKey: documentKeys.place(principlesId),
    }),
  );
}

describe("a document opened by its ID", () => {
  it("opens in its home project at the revision asked for", async () => {
    const { router } = await renderApp(`/documents/${id}?revision=1`);

    await expect(
      screen.findByRole("article", { name: "Release checklist" }),
    ).resolves.toBeVisible();
    expect(router.state.location.href).toBe(
      `/projects/PLAT/documents/${id}?revision=1`,
    );
  });

  it("opens an initiative's document in a project that links to it", async () => {
    linkPrinciples([
      issueLink("PLAT-12"),
      projectLink("LEG", true),
      projectLink("MOB"),
    ]);

    const { router } = await renderApp(`/documents/${principlesId}`);

    await expect(
      screen.findByRole("article", { name: "Launch principles" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/projects/MOB/documents/${principlesId}`,
    );
  });

  it("opens in an archived project when no other links to it", async () => {
    linkPrinciples([projectLink("LEG", true)]);

    const { router } = await renderApp(`/documents/${principlesId}`);

    await expect(
      screen.findByRole("article", { name: "Launch principles" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/projects/LEG/documents/${principlesId}`,
    );
  });

  it("shows that it is loading until the project's page takes over", async () => {
    const shown: (string | null | undefined)[] = [];
    const { router } = await renderApp(`/documents/${id}`);

    router.subscribe("onBeforeNavigate", () => {
      shown.push(
        screen.queryByRole("heading", { level: 1 })?.textContent,
        screen.queryByText("Loading the document")?.textContent,
      );
    });
    await screen.findByRole("article", { name: "Release checklist" });
    expect(shown.slice(0, 2)).toStrictEqual([
      "Document",
      "Loading the document",
    ]);
  });

  it("reads a document that no project links to where it is", async () => {
    const { router } = await renderApp(`/documents/${principlesId}`);

    const text = await screen.findByRole("article", {
      name: "Launch principles",
    });

    expect(
      within(text).getByText(/We can turn off anything new/u),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "Launch principles" }),
    ).toBeVisible();
    expect(screen.getByText("Platform launch · Revision 1")).toBeVisible();
    expect(screen.getByText(/^Revision 1, the latest/u)).toBeVisible();
    expect(router.state.location.pathname).toBe(`/documents/${principlesId}`);
  });

  it("shows the path to a document read where it is, with the pages above it by their ID", async () => {
    await changeAnswer(`/documents/${principlesId}`, () => ({
      path: [{ id, title: "How we launch" }],
    }));
    await renderApp(`/documents/${principlesId}`);

    const path = await screen.findByRole("navigation", { name: "Breadcrumb" });

    expect(
      within(path)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toStrictEqual([
      [
        "Platform launch initiative",
        expect.stringMatching(/^\/projects\?initiative=/u),
      ],
      ["How we launch", `/documents/${id}`],
    ]);
    expect(within(path).getByText("Launch principles")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("names the tab after a document read where it is, and says it is archived", async () => {
    await changeAnswer(`/documents/${principlesId}`, () => ({
      archivedAt: "2026-11-02T09:00:00.000Z",
    }));
    await renderApp(`/documents/${principlesId}`);

    await expect(
      screen.findByText("This document is archived."),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(document.title).toBe("Launch principles · Subspace");
    });
  });

  it("says that a document read where it is has no text", async () => {
    await changeAnswer(`/documents/${principlesId}`, () => ({ content: " " }));
    await renderApp(`/documents/${principlesId}`);
    await expect(
      screen.findByText("This document is empty."),
    ).resolves.toBeVisible();
  });

  it.each(["7", "latest"])(
    "says when ?revision=%s is not the one shown",
    async (asked) => {
      await renderApp(`/documents/${principlesId}?revision=${asked}`);

      await expect(
        screen.findByText(
          `Revision ${asked} isn’t available here. This is revision 1, the latest.`,
        ),
      ).resolves.toBeVisible();
    },
  );

  it.each(["1", ""])("shows ?revision=%s with no notice", async (asked) => {
    await renderApp(`/documents/${principlesId}?revision=${asked}`);
    await screen.findByRole("article", { name: "Launch principles" });
    expect(screen.queryByText(/isn’t available here/u)).not.toBeInTheDocument();
  });

  it("offers to try again when the projects do not load", async () => {
    const found = await call<object>("/projects?includeArchived=true");

    linkPrinciples([projectLink("MOB")]);
    server.use(
      http.get("*/api/v1/projects", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );

    const { router } = await renderApp(`/documents/${principlesId}`);
    const retry = await screen.findByRole("button", { name: "Try again" });

    expect(screen.queryByText(/No project/u)).not.toBeInTheDocument();
    server.use(
      http.get("*/api/v1/projects", () => HttpResponse.json(found.body)),
    );
    fireEvent.click(retry);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/projects/MOB/documents/${principlesId}`,
      );
    });
  });

  it("offers to try again when the document does not load", async () => {
    const { body } = await call<object>(`/documents/${id}`);

    answerDocument(id, {}, { status: 503 });
    await renderApp(`/documents/${id}`);

    const retry = await screen.findByRole("button", { name: "Try again" });

    answerDocument(id, body);
    fireEvent.click(retry);
    await expect(
      screen.findByRole("article", { name: "Release checklist" }),
    ).resolves.toBeVisible();
  });

  it("closes a document read where it is once it is gone, tab included", async () => {
    const { services } = await renderApp(`/documents/${principlesId}`);

    await waitFor(() => {
      expect(document.title).toBe("Launch principles · Subspace");
    });
    answerDocument(principlesId, {}, { status: 404 });
    await refresh(services);
    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(document.title).toBe("Document · Subspace");
    });
  });

  it("keeps a document read where it is when a refresh fails, and says so", async () => {
    const { services } = await renderApp(`/documents/${principlesId}`);

    await screen.findByRole("article", { name: "Launch principles" });
    answerDocument(principlesId, {}, { status: 503 });
    await refresh(services);
    await expect(
      screen.findByText(/the latest could not be read/u),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("article", { name: "Launch principles" }),
    ).toBeVisible();
  });

  it("has no accessibility violations where it is read alone", async () => {
    const { container } = await renderApp(`/documents/${principlesId}`);

    await screen.findByRole("article", { name: "Launch principles" });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows an issue's document by its key, on the page and in the tab", async () => {
    const { id: issueDocumentId } = await issueDocument();

    // As it may be pasted: in capitals, between spaces.
    await renderApp(`/documents/%20${issueDocumentId.toUpperCase()}%20`);

    await expect(
      screen.findByRole("heading", {
        level: 2,
        name: "Session storage design Design",
      }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(document.title).toBe("PLAT-DOC-4 · Subspace");
    });
    expect(
      screen.getByRole("heading", { level: 1, name: "PLAT-DOC-4" }),
    ).toBeVisible();
    expect(screen.getByText(/^PLAT-DOC-4 · revision 5/u)).toBeVisible();
    expect(
      within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByText(
        "PLAT-DOC-4",
      ),
    ).toBeVisible();
  });

  it("names an issue's document by its key when it lacks the revision", async () => {
    const { id: issueDocumentId } = await issueDocument();
    const address = `/documents/${issueDocumentId.toUpperCase()}`;

    await renderApp(`${address}?revision=9`);

    await expect(
      screen.findByText(/^PLAT-DOC-4 has 5 revisions\./u),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("link", { name: "Read revision 5, the latest" }),
    ).toHaveAttribute("href", address);
  });

  it("links an issue's document's revisions at the address it was opened by", async () => {
    const { id: issueDocumentId } = await issueDocument();
    const address = `/documents/${issueDocumentId.toUpperCase()}`;

    await renderApp(`${address}?revision=3`);

    await expect(
      screen.findByRole("link", { name: "Read revision 5" }),
    ).resolves.toHaveAttribute("href", address);
    await expect(
      screen.findByRole("link", { name: "Revision 4" }),
    ).resolves.toHaveAttribute("href", `${address}?revision=4`);
  });

  it("does not say whether a document it cannot open exists", async () => {
    await renderApp("/documents/00000000-0000-4000-8000-000000000904", {
      persona: "viewer",
    });

    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
  });
});
