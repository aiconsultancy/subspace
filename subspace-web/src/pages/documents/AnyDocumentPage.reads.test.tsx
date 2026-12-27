import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type {
  IssueDocument,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

const projectDocument = "00000000-0000-4000-8000-000000000902";

/** Counts the reads of a document. An issue document's page asks in capitals. */
function countReads(id: string) {
  const counts = [...new Set([id, id.toUpperCase()])].map((reference) =>
    countRequests(server.events, `/api/v1/documents/${reference}`),
  );

  return () => counts.reduce((total, count) => total + count(), 0);
}

/** Answers `GET /documents/{id}` with this from now on. */
function answer(id: string, body: object, status = 200) {
  server.use(
    ...[id, id.toUpperCase()].map((reference) =>
      http.get(`*/api/v1/documents/${reference}`, () =>
        HttpResponse.json(body, { status }),
      ),
    ),
  );
}

const issueHeading = { name: "Session storage design Design" };

async function issueDocument() {
  const { body } = await call<IssueDocument>("/documents/PLAT-DOC-4");

  return body;
}

describe("reading a document opened by its ID", () => {
  it("reads a project's document once", async () => {
    const reads = countReads(projectDocument);

    await renderApp(`/documents/${projectDocument}`);
    await screen.findByRole("article", { name: "Release checklist" });
    await screen.findByRole("link", { name: "Revision 1" });
    expect(reads()).toBe(1);
  });

  it("keeps a newer copy that the project's page already has", async () => {
    const { body } = await call<ProjectDocument>(
      `/documents/${projectDocument}`,
    );

    const { router, services } = await renderApp(
      `/documents/${projectDocument}`,
    );

    await screen.findByRole("article", { name: "Release checklist" });
    answer(projectDocument, {}, 503);
    act(() => {
      services.queryClient.setQueryData(
        documentKeys.projectDocument("PLAT", projectDocument),
        { ...body, title: "Launch checklist" },
      );
    });
    act(() => {
      router.history.push(`/documents/${projectDocument}`);
    });
    await expect(
      screen.findByRole("article", { name: "Launch checklist" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/projects/PLAT/documents/${projectDocument}`,
    );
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
    answer(document.id, { ...document, title: "Session store" });
    live.change("PLAT", issueIdOf("PLAT-12"), "PLAT-12");
    await expect(
      screen.findByRole("heading", { name: "Session store Design" }),
    ).resolves.toBeVisible();
    expect(reads()).toBe(3);
  });

  it("closes an issue's document when the person loses access to it", async () => {
    const document = await issueDocument();
    const { live } = await renderLive(`/documents/${document.id}`);

    await screen.findByRole("heading", issueHeading);
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    answer(document.id, {}, 404);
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

    answer(document.id, {}, 404);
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
