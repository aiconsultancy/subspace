import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { call, get } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type {
  IssueDocument,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

const id = "00000000-0000-4000-8000-000000000902";

/** The document as one an initiative holds, linked to these projects. */
async function holdInInitiative(
  links: readonly { readonly key: string; readonly archived: boolean }[],
  changes: Partial<ProjectDocument> = {},
) {
  const { body } = await call<ProjectDocument>(`/documents/${id}`);

  const home = {
    kind: "initiative",
    id: initiativeIds.platform,
    name: "Platform launch",
  } as const;

  server.use(
    http.get(`*/api/v1/documents/${id}`, () =>
      HttpResponse.json({ ...body, home, ...changes }),
    ),
    http.get(`*/api/v1/documents/${id}/references`, () =>
      HttpResponse.json({
        items: links.map(({ key, archived }) => ({
          target: {
            kind: "project",
            id: projects.find((project) => project.key === key)?.id,
          },
          label: key,
          archived,
          project: null,
        })),
        nextCursor: null,
        totalCount: links.length,
      }),
    ),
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
    await holdInInitiative([
      { key: "PLAT", archived: true },
      { key: "MOB", archived: false },
    ]);

    const { router } = await renderApp(`/documents/${id}`);

    await expect(
      screen.findByRole("article", { name: "Release checklist" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/projects/MOB/documents/${id}`,
    );
  });

  it("reads a document that no project links to where it is", async () => {
    await holdInInitiative([]);

    const { router } = await renderApp(`/documents/${id}`);

    const text = await screen.findByRole("article", {
      name: "Release checklist",
    });

    expect(within(text).getByText(/Agree the support rota/u)).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "Release checklist" }),
    ).toBeVisible();
    expect(screen.getByText("Platform launch · Revision 1")).toBeVisible();
    expect(screen.getByText(/^Revision 1, the latest/u)).toBeVisible();
    expect(router.state.location.pathname).toBe(`/documents/${id}`);
  });

  it("names the tab after a document read where it is, and says it is archived", async () => {
    await holdInInitiative([], { archivedAt: "2026-11-02T09:00:00.000Z" });
    await renderApp(`/documents/${id}`);

    await expect(
      screen.findByText("This document is archived."),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(document.title).toBe("Release checklist · Subspace");
    });
  });

  it.each(["7", "latest"])(
    "says when ?revision=%s is not the one shown",
    async (asked) => {
      await holdInInitiative([]);
      await renderApp(`/documents/${id}?revision=${asked}`);

      await expect(
        screen.findByText(
          `Revision ${asked} can’t be shown here, because this document is in no project you can open. This is revision 1, the latest.`,
        ),
      ).resolves.toBeVisible();
    },
  );

  it.each(["1", ""])("shows ?revision=%s with no notice", async (asked) => {
    await holdInInitiative([]);
    await renderApp(`/documents/${id}?revision=${asked}`);
    await screen.findByRole("article", { name: "Release checklist" });
    expect(screen.queryByText(/can’t be shown here/u)).not.toBeInTheDocument();
  });

  it("offers to try again when the projects do not load", async () => {
    const found = await call<object>("/projects?includeArchived=true");

    await holdInInitiative([{ key: "MOB", archived: false }]);
    server.use(
      http.get("*/api/v1/projects", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );

    const { router } = await renderApp(`/documents/${id}`);
    const retry = await screen.findByRole("button", { name: "Try again" });

    expect(screen.queryByText(/No project/u)).not.toBeInTheDocument();
    server.use(
      http.get("*/api/v1/projects", () => HttpResponse.json(found.body)),
    );
    fireEvent.click(retry);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/projects/MOB/documents/${id}`,
      );
    });
  });

  it("has no accessibility violations where it is read alone", async () => {
    await holdInInitiative([]);

    const { container } = await renderApp(`/documents/${id}`);

    await screen.findByRole("article", { name: "Release checklist" });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("still shows an issue's document", async () => {
    const response = await get("/documents/PLAT-DOC-4");
    const document = (await response.json()) as IssueDocument;

    await renderApp(`/documents/${document.id}`);

    await expect(
      screen.findByRole("heading", {
        level: 2,
        name: "Session storage design Design",
      }),
    ).resolves.toBeVisible();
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
