import { describe, expect, it } from "vitest";

import { sampleFileUrl, sampleFiles } from "@/mocks/fixtures/files.ts";
import { setPersona } from "@/mocks/state.ts";

function sample(fileName: string) {
  const file = sampleFiles.find((candidate) => candidate.fileName === fileName);

  if (file === undefined) throw new Error(`No sample ${fileName}.`);

  return file;
}

async function get(path: string, signedIn = true) {
  return fetch(`http://localhost${path}`, {
    headers: signedIn ? { Authorization: "Bearer mock" } : {},
  });
}

describe("the sample file routes", () => {
  it("serves a file's bytes, typed and named", async () => {
    const file = sample("deployment-notes.txt");
    const response = await get(sampleFileUrl(file));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain");
    expect(response.headers.get("Content-Disposition")).toBe(
      "attachment; filename*=UTF-8''deployment-notes.txt",
    );
    await expect(response.text()).resolves.toContain("Drain the worker pool.");
  });

  it("serves the Word package it declares", async () => {
    const file = sample("project-brief.docx");
    const response = await get(sampleFileUrl(file));

    expect((await response.arrayBuffer()).byteLength).toBe(file.sizeBytes);
  });

  it("serves images in Markdown at the media path only", async () => {
    const image = sample("screenshot.png");

    expect((await get(sampleFileUrl(image))).status).toBe(200);
    expect((await get(`/api/v1/issues/attachments/${image.id}`)).status).toBe(
      404,
    );
  });

  it("answers 404 for unknown files and files in projects the persona cannot read", async () => {
    expect(
      (
        await get(
          "/api/v1/issues/attachments/00000000-0000-4000-8000-000000000000",
        )
      ).status,
    ).toBe(404);

    setPersona("viewer");

    expect((await get(sampleFileUrl(sample("store-listing.png")))).status).toBe(
      404,
    );
    expect((await get(sampleFileUrl(sample("budget.xlsx")))).status).toBe(200);
  });

  it("needs a session", async () => {
    expect(
      (await get(sampleFileUrl(sample("budget.xlsx")), false)).status,
    ).toBe(401);
  });
});
