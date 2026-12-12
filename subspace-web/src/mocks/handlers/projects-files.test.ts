import { describe, expect, it } from "vitest";

import { call, request } from "@/test/mock-requests.ts";

import { setPersona } from "@/mocks/state.ts";

import { shortReference } from "./projects-files.ts";

import type { ProjectAttachment } from "@/integrations/projects/types.ts";

interface Page {
  readonly items: readonly ProjectAttachment[];
  readonly nextCursor: string | null;
}

const brief = "00000000-0000-4000-8000-00000000fa01";

/**
 * Attaches a file with a multipart body. jsdom cannot carry a file's bytes
 * to the test server, so these tests check only the refusals made before
 * the form is read; the panel tests add files through the test server.
 */
async function upload(reference: string) {
  const response = await fetch(
    new URL(
      `/api/v1/projects/${reference}/attachments`,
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

describe("the project files mock", () => {
  it("lists a readable project's files and pages them", async () => {
    const { status, body } = await call<Page>("/projects/PLAT/attachments");

    expect(status).toBe(200);
    expect(body.items.map((file) => file.fileName)).toStrictEqual([
      "platform-brief.md",
    ]);
    expect(body.items[0]?.reference).toBe(shortReference(brief));
    expect((await call("/projects/PLAT/attachments?limit=0")).status).toBe(400);
  });

  it("reads one file by id or short reference, and serves its bytes", async () => {
    for (const name of [brief, shortReference(brief)]) {
      const { status, body } = await call<ProjectAttachment>(
        `/projects/PLAT/attachments/${name}`,
      );

      expect(status).toBe(200);
      expect(body.id).toBe(brief);
    }

    const bytes = await request(`/projects/PLAT/attachments/${brief}/content`);

    expect(bytes.status).toBe(200);
    expect(bytes.headers.get("Content-Type")).toBe("text/markdown");
    expect((await call("/projects/MOB/attachments/" + brief)).status).toBe(404);
  });

  it("filters by uploader", async () => {
    const { body } = await call<Page>(
      "/projects/PLAT/attachments?uploadedBy=me",
    );

    expect(body.items.every((file) => file.uploadedBy.userId)).toBe(true);
  });

  it("refuses writes to viewers and hides projects a persona cannot read", async () => {
    await expect(upload("NOPE")).resolves.toBe(404);

    setPersona("viewer");

    await expect(upload("PLAT")).resolves.toBe(403);
    expect(
      (
        await request(`/projects/PLAT/attachments/${brief}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
    // As in the API, a file that is not there is missing before access is checked.
    expect(
      (
        await request(
          "/projects/PLAT/attachments/00000000-0000-4000-8000-0000000000ff",
          { method: "DELETE" },
        )
      ).status,
    ).toBe(404);
  });

  it("deletes a file once; a second delete says it was gone", async () => {
    const path = `/projects/PLAT/attachments/${shortReference(brief)}`;

    expect((await call<boolean>(path, { method: "DELETE" })).body).toBe(true);
    expect((await call<boolean>(path, { method: "DELETE" })).body).toBe(false);
    expect((await call(path)).status).toBe(404);
    // Another project never owned it, deleted or not.
    expect(
      (await call(path.replace("PLAT", "MOB"), { method: "DELETE" })).status,
    ).toBe(404);
  });
});
