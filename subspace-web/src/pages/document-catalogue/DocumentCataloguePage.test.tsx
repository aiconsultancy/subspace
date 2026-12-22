import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { projectDocuments } from "@/mocks/fixtures/documents.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const endpoint = "*/api/v1/projects/PLAT/documents";
const architecture = /^Platform API architecture/u;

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

  it("keeps the cursor in the address and restores that page when going back", async () => {
    server.use(
      http.get(
        endpoint,
        () =>
          HttpResponse.json({
            items: [projectDocuments[0]],
            nextCursor: "1",
          }),
        { once: true },
      ),
    );
    const { router } = await renderApp("/documents?project=PLAT");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Next page" }));

    const result = await screen.findByRole("link", {
      name: /^Release checklist/u,
    });

    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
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
      http.get(endpoint, () => HttpResponse.json({}, { status: 403 })),
    );
    act(() => {
      live.change("PLAT", "fixture", "PLAT-31");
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
