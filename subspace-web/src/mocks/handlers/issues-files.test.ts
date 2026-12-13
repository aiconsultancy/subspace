import { describe, expect, it } from "vitest";

import { call, get } from "@/test/mock-requests.ts";

import { sampleFileUrl, sampleFiles } from "@/mocks/fixtures/files.ts";

import { setPersona } from "@/mocks/state.ts";

import type { Attachment } from "@/components/content/types.ts";

interface Page {
  readonly items: readonly Attachment[];
}

/**
 * Attaches a file with a multipart body. jsdom's `File` cannot carry bytes
 * to the test server, nor can the server read a form here, so these tests
 * check only the refusals made before the form is read; the browser tests
 * add real files.
 */
async function upload(reference: string) {
  const response = await fetch(
    new URL(
      `/api/v1/issues/${reference}/attachments`,
      globalThis.location.origin,
    ),
    {
      method: "POST",
      headers: {
        Authorization: "Bearer mock-admin",
        "Content-Type": "multipart/form-data; boundary=mock-boundary",
      },
      body: "--mock-boundary--\r\n",
    },
  );

  return response.status;
}

function sample(fileName: string) {
  const file = sampleFiles.find((candidate) => candidate.fileName === fileName);

  if (file === undefined) throw new Error(`No sample ${fileName}.`);

  return file;
}

async function remove(id: string) {
  return call(`/issues/attachments/${id}/remove`, { method: "POST" });
}

async function restore(id: string) {
  return call(`/issues/PLAT-31/attachments/${id}/restore`, { method: "POST" });
}

/** A file as PLAT-31's attachments list it now. */
async function listedOnPlat31(fileName: string) {
  const { body } = await call<Page>("/issues/PLAT-31/attachments");
  const file = body.items.find((item) => item.fileName === fileName);

  if (file === undefined) throw new Error(`${fileName} is not listed.`);

  return file;
}

async function names(path: string) {
  const { body } = await call<Page>(path);

  return body.items.map((file) => file.fileName);
}

describe("the issue files mock", () => {
  it("refuses a file for an issue the persona cannot change or see", async () => {
    await expect(upload("PLAT-999")).resolves.toBe(404);

    setPersona("viewer");

    await expect(upload("PLAT-4")).resolves.toBe(403);
  });

  it("removes a file once, so it is listed as removed and no longer served", async () => {
    const budget = sample("budget.xlsx");

    await expect(remove(budget.id)).resolves.toStrictEqual({
      status: 200,
      body: true,
    });
    await expect(remove(budget.id)).resolves.toStrictEqual({
      status: 200,
      body: false,
    });
    await expect(names("/issues/PLAT-31/attachments")).resolves.not.toContain(
      "budget.xlsx",
    );
    await expect(
      names("/issues/PLAT-31/attachments/removed"),
    ).resolves.toStrictEqual(["budget.xlsx"]);
    expect((await get(sampleFileUrl(budget))).status).toBe(404);
  });

  it("restores a removed file once", async () => {
    const budget = sample("budget.xlsx");

    await remove(budget.id);

    await expect(restore(budget.id)).resolves.toStrictEqual({
      status: 200,
      body: true,
    });
    await expect(restore(budget.id)).resolves.toStrictEqual({
      status: 200,
      body: false,
    });
    await expect(names("/issues/PLAT-31/attachments")).resolves.toContain(
      "budget.xlsx",
    );
  });

  it("lists every file as a file, and refuses to remove one a comment links to", async () => {
    const { body } = await call<Page>("/issues/PLAT-31/attachments");

    const picture = body.items.find(
      (file) => file.fileName === "dashboard-mock-up.png",
    );

    expect(body.items.every((file) => file.kind === "file")).toBe(true);
    expect(picture?.removal).toBe("linked");
    await expect(
      remove(sample("dashboard-mock-up.png").id),
    ).resolves.toMatchObject({ status: 409 });
  });

  it("refuses to remove a file a newly posted comment links to", async () => {
    const flow = await listedOnPlat31("request-flow.svg");

    await call("/issues/PLAT-31/comments", {
      method: "POST",
      body: { body: `The flow: [request-flow.svg](${flow.url})` },
    });

    await expect(listedOnPlat31("request-flow.svg")).resolves.toMatchObject({
      removal: "linked",
    });
    await expect(remove(flow.mediaId)).resolves.toMatchObject({
      status: 409,
    });
  });

  it("refuses to remove for a viewer, and to restore an unknown file", async () => {
    await expect(restore("unknown")).resolves.toMatchObject({ status: 404 });

    setPersona("viewer");

    await expect(remove(sample("budget.xlsx").id)).resolves.toMatchObject({
      status: 403,
    });
  });
});
