import { describe, expect, it } from "vitest";

import { launchPrinciplesId } from "@/mocks/fixtures/documents.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type {
  DraftState,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

const comment = async (path: string, body: string) =>
  call(`${path}/comments`, { method: "POST", body: { body } });

const choose = async (path: string, subscribed: boolean) =>
  call(`${path}/subscription`, { method: "PUT", body: { subscribed } });

describe("following a document in the mock", () => {
  it("starts with the first comment, unless the person chose not to", async () => {
    const path = `/documents/${launchPrinciplesId}`;

    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: false, explicitChoice: false } },
    });
    await comment(path, "Hello");
    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: true, explicitChoice: false } },
    });

    const choice = { subscribed: false, explicitChoice: true };

    await expect(choose(path, false)).resolves.toMatchObject({
      body: { documentId: launchPrinciplesId, ...choice },
    });
    await comment(path, "Hello again");
    await expect(call(path)).resolves.toMatchObject({
      body: { version: 1, subscription: choice },
    });
  });

  it("starts with a document's creation", async () => {
    const { body } = await call<{ document: ProjectDocument }>("/documents", {
      method: "POST",
      body: { title: "Late fees", parentId: webDocumentIds.supportGuide },
    });

    await expect(call(`/documents/${body.document.id}`)).resolves.toMatchObject(
      {
        body: { subscription: { subscribed: true, explicitChoice: false } },
      },
    );
  });

  it("starts with the first revision, unless the person chose not to", async () => {
    const id = webDocumentIds.supportGuide;
    const path = `/documents/${id}`;
    const draft = `/projects/WEB/document-drafts/project/${id}`;

    const publish = async (baseRevision: number) => {
      const saved = await call<DraftState>(draft, {
        method: "PUT",
        body: {
          title: "Guide",
          content: `After ${baseRevision}`,
          baseRevision,
        },
      });

      await call(`${draft}/publish`, {
        method: "POST",
        body: { token: saved.body.draft?.token },
      });

      return call(path);
    };

    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: false, explicitChoice: false } },
    });
    await expect(publish(1)).resolves.toMatchObject({
      body: {
        revisionNumber: 2,
        subscription: { subscribed: true, explicitChoice: false },
      },
    });
    await choose(path, false);
    await expect(publish(2)).resolves.toMatchObject({
      body: {
        revisionNumber: 3,
        subscription: { subscribed: false, explicitChoice: true },
      },
    });
  });

  it("is each person's own choice", async () => {
    const path = `/documents/${launchPrinciplesId}`;

    await choose(path, true);
    setPersona("viewer");
    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: false, explicitChoice: false } },
    });
    await choose(path, false);
    setPersona("admin");
    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: true, explicitChoice: true } },
    });
  });
});
