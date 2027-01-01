import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { projectDocuments } from "@/mocks/fixtures/documents.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const endpoint = "*/api/v1/document-references/project/PLAT";
const architecture = /^Platform API architecture/u;
const rows = projectDocuments.map((item) => ({ ...item, home: null }));

describe("Documents", () => {
  it("searches issue documents and opens the revision from the result", async () => {
    const { router } = await renderApp("/documents?project=PLAT");
    const user = userEvent.setup();

    await screen.findByRole("link", { name: architecture });
    await user.click(screen.getByRole("button", { name: "Issue documents" }));
    const search = screen.getByRole("searchbox", { name: "Search documents" });

    await user.type(search, "session storage");
    await user.keyboard("{Enter}");

    const result = await screen.findByRole("link", {
      name: /^Session storage design/u,
    });

    expect(result).toHaveAttribute(
      "href",
      "/documents/PLAT-DOC-4?catalogueProject=PLAT&catalogueQ=session+storage&revision=5",
    );
    expect(screen.queryByRole("link", { name: /^Session API/u })).toBeNull();
    await user.click(result);
    await screen.findByRole("heading", { name: "PLAT-DOC-4", level: 1 });
    act(() => {
      router.history.back();
    });
    await screen.findByRole("link", { name: /^Session storage design/u });
    expect(
      screen.getByRole("button", { name: "Issue documents", pressed: true }),
    ).toBeVisible();
    expect(
      screen.getByRole("searchbox", { name: "Search documents" }),
    ).toHaveValue("session storage");
  });

  it("returns from a revision to the same issue documents tab inside its project", async () => {
    const { router } = await renderApp(
      "/projects/PLAT/documents?tab=issue&q=storage&cursor=0",
    );

    const user = userEvent.setup();

    await user.click(
      await screen.findByRole("link", { name: /^Session storage design/u }),
    );
    await user.click(await screen.findByRole("link", { name: "Revision 3" }));
    await screen.findByRole("region", {
      name: "Human approval history · revision 3",
    });
    await user.click(screen.getByRole("link", { name: "Back to Documents" }));
    await screen.findByRole("button", {
      name: "Issue documents",
      pressed: true,
    });
    expect(router.state.location.pathname).toBe("/projects/PLAT/documents");
    expect(router.state.location.search).toMatchObject({
      tab: "issue",
      q: "storage",
      cursor: "0",
    });
    expect(router.state.location.search.project).toBeUndefined();
    expect(
      within(screen.getByRole("list", { name: "Work" })).getByRole("link", {
        current: "page",
      }),
    ).toHaveTextContent("Projects");
    expect(
      screen.getByRole("navigation", { name: "Platform API pages" }),
    ).toBeVisible();
  });

  it("creates a document and returns to the filtered catalogue tab and page", async () => {
    const catalogue =
      "/projects/PLAT/documents?tab=issue&q=storage&cursor=%220%22";

    const { router } = await renderApp(catalogue);
    const user = userEvent.setup();

    await screen.findByRole("link", { name: /^Session storage design/u });
    await user.click(
      await screen.findByRole("button", { name: "New document" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "New document" });
    await user.type(within(dialog).getByLabelText("Title"), "Late fees{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Close editor" }),
    );
    await expect(
      screen.findByRole("link", { name: "Back to Documents" }),
    ).resolves.toHaveAttribute("href", catalogue);
    await user.click(screen.getByRole("link", { name: "Back to Documents" }));
    await screen.findByRole("link", { name: /^Session storage design/u });
    expect(router.state.location.href).toBe(catalogue);
  });

  it("keeps the cursor in the address and restores that page when going back", async () => {
    server.use(
      http.get(
        endpoint,
        () =>
          HttpResponse.json({
            items: [rows[0]],
            nextCursor: "1",
          }),
        { once: true },
      ),
    );
    const { router } = await renderApp("/documents?project=PLAT&q=the");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Next page" }));

    const result = await screen.findByRole("link", {
      name: /^Release checklist/u,
    });

    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
      q: "the",
      cursor: "1",
    });
    await user.click(result);
    await screen.findByRole("heading", { name: "Release checklist", level: 1 });
    act(() => {
      router.history.back();
    });
    await screen.findByRole("link", { name: /^Release checklist/u });
    expect(screen.getByRole("button", { name: "First page" })).toBeVisible();
  });

  it("returns from the reader to page three, then goes back one cursor at a time", async () => {
    mockDocumentPages();
    await renderApp("/documents?project=PLAT&q=the");
    const user = userEvent.setup();
    const next = () => screen.findByRole("button", { name: "Next page" });

    const previous = () =>
      screen.findByRole("button", { name: "Previous page" });

    await user.click(await next());
    await screen.findByRole("link", { name: /^Release checklist/u });
    await user.click(await next());
    await user.click(
      await screen.findByRole("link", { name: /^Old onboarding notes/u }),
    );
    await user.click(
      await screen.findByRole("link", { name: "Back to Documents" }),
    );
    await screen.findByRole("link", { name: /^Old onboarding notes/u });

    const pager = screen.getByRole("navigation", { name: "Document pages" });

    await expect(axe(pager)).resolves.toHaveNoViolations();
    await user.click(await previous());
    await screen.findByRole("link", { name: /^Release checklist/u });
    await user.click(await previous());
    await screen.findByRole("link", { name: architecture });
    expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
  });

  it("isolates visits by search and clears them when access changes", async () => {
    mockDocumentPages();

    const { services, router } = await renderApp(
      "/documents?project=PLAT&q=the",
    );

    const user = userEvent.setup();
    const previous = { name: "Previous page" };

    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await screen.findByRole("button", previous);
    await act(async () => {
      await router.navigate({
        to: "/documents",
        search: {
          project: "PLAT",
          cursor: "middle",
          tab: undefined,
          q: "other",
        },
      });
    });
    expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
    await act(async () => {
      await router.navigate({
        to: "/documents",
        search: {
          project: "PLAT",
          cursor: "middle",
          tab: undefined,
          q: "the",
        },
      });
    });
    await screen.findByRole("button", previous);
    act(() => {
      services.accessResets.run();
    });
    expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
  });

  it("puts the project's files one heading level below the page", async () => {
    await renderApp("/documents?project=PLAT");

    await expect(
      screen.findByRole("heading", { level: 2, name: /^Files/u }),
    ).resolves.toBeVisible();
  });

  it("reads a shared issue tab and allows switching back to project documents", async () => {
    await renderApp("/documents?project=PLAT&scope=issue");
    const user = userEvent.setup();

    await screen.findByRole("link", { name: /^Session storage design/u });
    await user.click(screen.getByRole("button", { name: "Project documents" }));
    await expect(
      screen.findByRole("link", { name: architecture }),
    ).resolves.toBeVisible();
  });

  it("redirects shared project document links and keeps the catalogue location", async () => {
    const id = "00000000-0000-4000-8000-000000000902";

    const { router } = await renderApp(
      `/documents/project/PLAT/${id}?revision=1&from=documents&project=PLAT&q=release&cursor=last`,
    );

    await screen.findByRole("heading", { name: "Release checklist", level: 1 });
    expect(router.state.location.pathname).toBe(
      `/projects/PLAT/documents/${id}`,
    );
    expect(router.state.location.search).toMatchObject({ revision: 1 });
    expect(
      screen.getByRole("link", { name: "Back to Documents" }),
    ).toHaveAttribute("href", "/documents?project=PLAT&q=release&cursor=last");
  });

  it("keeps a shared issue document's return filters through revision changes", async () => {
    await renderApp(
      "/documents/PLAT-DOC-4?from=documents&scope=issue&project=PLAT&q=storage&cursor=more",
    );
    const user = userEvent.setup();

    await user.click(await screen.findByRole("link", { name: "Revision 3" }));
    await screen.findByRole("region", {
      name: "Human approval history · revision 3",
    });
    expect(
      screen.getByRole("link", { name: "Back to Documents" }),
    ).toHaveAttribute(
      "href",
      "/documents?project=PLAT&tab=issue&q=storage&cursor=more",
    );
  });

  it("hides stale catalogue rows and project files when a live refresh refuses access", async () => {
    const { live, services } = await renderLive("/documents?project=PLAT", {
      persona: "contributor",
    });

    const user = userEvent.setup();

    await screen.findByRole("link", { name: architecture });
    await user.click(screen.getByRole("button", { name: "Issue documents" }));
    await screen.findByRole("link", { name: /^Session storage design/u });
    await user.click(screen.getByRole("button", { name: "Project documents" }));
    await screen.findByRole("link", { name: architecture });
    await screen.findByRole("list", { name: "Project files" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    server.use(
      http.get("*/api/v1/documents", () =>
        HttpResponse.json({}, { status: 403 }),
      ),
    );
    act(() => {
      live.documentChanged("document-1");
    });

    await screen.findByRole("heading", { name: "Not allowed" });
    expect(screen.queryByRole("link", { name: architecture })).toBeNull();
    expect(screen.queryByRole("list", { name: "Project files" })).toBeNull();
    expect(
      services.queryClient
        .getQueriesData({ queryKey: documentKeys.catalogue("PLAT") })
        .map(([, data]) => data),
    ).toStrictEqual([undefined]);
  });
});

function mockDocumentPages() {
  server.use(
    http.get(endpoint, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      const index = [null, "middle", "last"].indexOf(cursor);

      return HttpResponse.json({
        items: [rows[index]],
        nextCursor: ["middle", "last", null][index],
      });
    }),
  );
}
