import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import {
  answerDocument,
  checklist,
  checklistId,
  countReads,
  issueDocument,
  openDetails,
  principles,
  principlesId,
  projectIdOf,
} from "@/test/document-by-id.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

const issueHeading = { name: "Session storage design Design" };

/** Opens the checklist by its ID, a minute after reading it in PLAT as this. */
async function openAgain(document: ProjectDocument) {
  const { router, services } = await renderApp("/inbox");

  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  services.queryClient.setQueryData(
    documentKeys.place(checklistId),
    { kind: "shared", document, projectId: projectIdOf("PLAT") },
    { updatedAt: Date.now() - 60_000 },
  );
  act(() => {
    router.history.push(`/documents/${checklistId}`);
  });

  return router;
}

describe("reading a document opened by its ID", () => {
  it("reads a project's document once", async () => {
    const reads = countReads(checklistId);

    await renderApp(`/documents/${checklistId}`);
    await screen.findByRole("article", { name: "Release checklist" });
    await openDetails();
    await screen.findByRole("link", { name: "Revision 1" });
    expect(reads()).toBe(1);
  });

  it("keeps a newer copy that the project's page already has", async () => {
    const body = await checklist();

    const { router, services } = await renderApp(`/documents/${checklistId}`);

    await screen.findByRole("article", { name: "Release checklist" });
    answerDocument(checklistId, {}, { status: 503 });
    act(() => {
      services.queryClient.setQueryData(
        documentKeys.projectDocument("PLAT", checklistId),
        { ...body, title: "Launch checklist" },
      );
    });
    act(() => {
      router.history.push(`/documents/${checklistId}`);
    });
    await expect(
      screen.findByRole("article", { name: "Launch checklist" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/projects/PLAT/documents/${checklistId}`,
    );
  });

  it("opens in the project that a document has moved to since", async () => {
    const body = await checklist();
    const home = { ...body.home, id: projectIdOf("MOB") };

    answerDocument(checklistId, { ...body, home });

    const router = await openAgain(body);

    await screen.findByRole("article", { name: "Release checklist" });
    expect(router.state.location.pathname).toBe(
      `/projects/MOB/documents/${checklistId}`,
    );
  });

  it("reads an old copy again on the project's page", async () => {
    const body = await checklist();

    answerDocument(checklistId, {}, { status: 400, once: true });
    await openAgain({ ...body, title: "Old checklist" });
    await expect(
      screen.findByRole("article", { name: "Release checklist" }),
    ).resolves.toBeVisible();
  });

  it("reads an initiative's document again when it hears of a new revision", async () => {
    const document = await principles();
    const { live } = await renderLive(`/documents/${principlesId}`);

    await screen.findByRole("article", { name: "Launch principles" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    answerDocument(principlesId, { ...document, title: "How we launch" });
    act(() => {
      live.documentChanged(principlesId);
    });
    await expect(
      screen.findByRole("article", { name: "How we launch" }),
    ).resolves.toBeVisible();
  });

  it("reads an issue's document once", async () => {
    const { id } = await issueDocument();
    const reads = countReads(id);

    await renderApp(`/documents/${id}`);
    await screen.findByRole("heading", issueHeading);
    await screen.findByRole("link", { name: /^Revision 1/u });
    expect(reads()).toBe(1);
  });

  it("refreshes an issue's document with one read, as its key does", async () => {
    const document = await issueDocument();
    const reads = countReads(document.id);
    const { live } = await renderLive(`/documents/${document.id}`);

    // The stream reads everything again when it connects.
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(reads()).toBe(2);
    });
    answerDocument(document.id, { ...document, title: "Session store" });
    live.change("PLAT", issueIdOf("PLAT-12"), "PLAT-12");
    await expect(
      screen.findByRole("heading", { name: "Session store Design" }),
    ).resolves.toBeVisible();
    expect(reads()).toBe(3);
  });

  it("keeps the key of an issue's document that a refresh finds gone", async () => {
    const { id } = await issueDocument();
    const { live } = await renderLive(`/documents/${id}`);

    await screen.findByRole("heading", issueHeading);
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    answerDocument(id, {}, { status: 404 });
    live.change("PLAT", issueIdOf("PLAT-12"), "PLAT-12");
    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "PLAT-DOC-4" }),
    ).toBeVisible();
    expect(document.title).toBe("PLAT-DOC-4 · Subspace");
  });

  it("closes an issue's document when the person loses access to it", async () => {
    const document = await issueDocument();
    const { live } = await renderLive(`/documents/${document.id}`);

    await screen.findByRole("heading", issueHeading);
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    answerDocument(document.id, {}, { status: 404 });
    live.accessChanged();
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Document not found" }),
      ).toBeVisible();
    });
  });

  it("forgets an answer that arrives after the access to it was lost", async () => {
    const document = await issueDocument();
    const reads = countReads(document.id);
    const held = Promise.withResolvers<undefined>();

    answerDocument(document.id, {}, { status: 404 });
    server.use(
      http.get(
        `*/api/v1/documents/${document.id}`,
        async () => {
          await held.promise;

          return HttpResponse.json(document);
        },
        { once: true },
      ),
    );

    const { services } = await renderApp(`/documents/${document.id}`);

    await waitFor(() => {
      expect(reads()).toBe(1);
    });
    act(() => {
      services.accessResets.run();
    });
    await screen.findByRole("heading", { name: "Document not found" });
    held.resolve(undefined);
    // A later request has been answered, so the held one has been too.
    await issueDocument();
    expect(
      services.queryClient.getQueryData(documentKeys.latest(document.id)),
    ).toBeUndefined();
  });
});
