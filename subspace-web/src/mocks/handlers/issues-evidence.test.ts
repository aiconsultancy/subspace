// oxlint-disable-next-line import/no-nodejs-modules -- The test uses Undici’s native File for multipart parsing in jsdom.
import { File as NodeFile } from "node:buffer";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { maxIssueEvidenceImages } from "@/lib/files/attachment-rules.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { sampleFiles } from "@/mocks/fixtures/files.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, get, send } from "@/test/mock-requests.ts";

import type {
  IssueDetail,
  IssueEvidence,
  IssuePullRequest,
} from "@/integrations/issues/types.ts";
import type { Page } from "@/lib/api/pages.ts";

const list = "/issues/PLAT-31/evidence";
const entry = `${list}/${issueEvidenceEntry.id}`;
const [image, secondImage] = issueEvidenceEntry.media;

const attachment = sampleFiles.find(
  ({ fileName }) => fileName === "dashboard-mock-up.png",
);

if (!image || !secondImage || !attachment)
  throw new Error("Missing file fixtures.");

const imageId = image.id;
const imagePath = `${entry}/images/${image.id}`;
const attachmentPath = `${entry}/images/${attachment.id}`;

async function upload(fileName: string, mediaType: string) {
  const edge = "mock-evidence-boundary";

  return fetch(new URL(`/api/v1${entry}/images`, globalThis.location.origin), {
    method: "POST",
    headers: {
      Authorization: "Bearer mock-admin",
      "Content-Type": `multipart/form-data; boundary=${edge}`,
    },
    body: Buffer.concat([
      Buffer.from(
        `--${edge}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mediaType}\r\n\r\n`,
      ),
      Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "base64",
      ),
      Buffer.from(`\r\n--${edge}--\r\n`),
    ]),
  });
}

describe("the issue evidence mock", () => {
  it.each(["https:example.com/pull/1", "https:/example.com/pull/1"])(
    "rejects a pull request URL without the literal HTTPS prefix (%s)",
    async (pullRequestUrl) => {
      const fields = { title: "Test link", pullRequestUrl };

      await expect(
        call(list, { method: "POST", body: fields }),
      ).resolves.toMatchObject({
        status: 400,
        body: {
          errors: { pullRequestUrl: ["Enter an HTTPS pull request URL."] },
        },
      });
      await expect(
        call(entry, { method: "PATCH", body: { ...fields, version: 1 } }),
      ).resolves.toMatchObject({
        status: 400,
        body: {
          errors: { pullRequestUrl: ["Enter an HTTPS pull request URL."] },
        },
      });
    },
  );

  it("checks sign-in, project scope and archived issues", async () => {
    expect((await get(list, null)).status).toBe(401);
    expect((await get("/issues/PLAT-999/evidence")).status).toBe(404);
    expect(
      (await send("POST", "/issues/PLAT-41/evidence", { title: "Archived" }))
        .status,
    ).toBe(409);

    setPersona("waiting");

    expect((await get(list)).status).toBe(404);
    expect((await get(imagePath)).status).toBe(404);
  });

  it("serves a viewer only the entries and bytes on the requested issue", async () => {
    setPersona("viewer");

    await expect(call<Page<IssueEvidence>>(list)).resolves.toMatchObject({
      status: 200,
      body: { items: [{ canEdit: false }] },
    });
    expect((await get(imagePath)).status).toBe(200);
    expect(
      (
        await get(
          `/issues/PLAT-4/evidence/${issueEvidenceEntry.id}/images/${imageId}`,
        )
      ).status,
    ).toBe(404);
    expect((await send("POST", list, { title: "New entry" })).status).toBe(403);
    expect(
      (await send("PATCH", entry, { title: "Changed", version: 1 })).status,
    ).toBe(403);
  });

  it.each([
    ["PLAT-2", 39],
    ["MOB-2", 40],
    ["PLAT-31", 42],
  ] as const)(
    "offers and summarises the pull request linked to the %s fixture",
    async (key, number) => {
      const { body: evidence } = await call<Page<IssueEvidence>>(
        `/issues/${key}/evidence`,
      );

      const { body: pulls, status } = await call<Page<IssuePullRequest>>(
        `/issues/${key}/pull-requests`,
      );

      expect(status).toBe(200);
      expect(pulls.items).toMatchObject([{ number, state: "merged" }]);
      expect(
        evidence.items.map(({ pullRequestUrl }) => pullRequestUrl),
      ).toStrictEqual(pulls.items.map(({ url }) => url));
      await expect(
        call<Pick<IssueDetail, "pullRequestSummary">>(`/issues/${key}`),
      ).resolves.toMatchObject({
        status: 200,
        body: {
          pullRequestSummary: { total: 1, open: 0, merged: 1, closed: 0 },
        },
      });
    },
  );

  it("pages entries newest first and rejects out-of-range limits and stale versions", async () => {
    expect((await send("POST", list, { title: "Newer entry" })).status).toBe(
      201,
    );

    const { body } = await call<Page<IssueEvidence>>(`${list}?limit=1`);

    expect(body.items.map(({ title }) => title)).toStrictEqual(["Newer entry"]);
    await expect(
      call<Page<IssueEvidence>>(`${list}?limit=1&cursor=${body.nextCursor}`),
    ).resolves.toMatchObject({
      status: 200,
      body: { items: [{ id: issueEvidenceEntry.id }], nextCursor: null },
    });
    expect([
      (await get(`${list}?limit=201`)).status,
      (await get(`${list}?limit=0`)).status,
    ]).toStrictEqual([400, 400]);
    await expect(
      call(entry, { method: "PATCH", body: { version: 2, note: "Stale" } }),
    ).resolves.toMatchObject({
      status: 409,
      body: { currentVersion: 1 },
    });
  });

  it("accepts only images and enforces the twelve-screenshot limit even with concurrent uploads", async () => {
    // The test runner supplies jsdom's File but native Undici parses the multipart body.
    vi.stubGlobal("File", NodeFile);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    expect((await upload("notes.txt", "text/plain")).status).toBe(400);

    const tries = maxIssueEvidenceImages - issueEvidenceEntry.media.length + 1;

    const responses = await Promise.all(
      Array.from({ length: tries }, (_, index) =>
        upload(`check-${index}.gif`, "image/gif"),
      ),
    );

    expect(responses.map(({ status }) => status).toSorted()).toStrictEqual([
      ...Array<number>(tries - 1).fill(201),
      409,
    ]);

    const { body } = await call<Page<IssueEvidence>>(list);

    expect(body.items[0]?.media).toHaveLength(maxIssueEvidenceImages);
    expect(body.items[0]?.version).toBe(1);

    await send("POST", `${imagePath}/remove`, undefined);
    expect((await upload("replacement.gif", "image/gif")).status).toBe(201);
  });

  it("keeps image bytes and removal routes separate from attachments", async () => {
    await expect(
      Promise.all([
        get(`/issues/attachments/${image.id}`),
        get(`/issues/media/${image.id}`),
        send("POST", `/issues/attachments/${image.id}/remove`, {}),
        send("POST", `/issues/PLAT-31/attachments/${image.id}/restore`, {}),
        get(attachmentPath),
        send("POST", `${attachmentPath}/remove`, undefined),
      ]).then((responses) => responses.map(({ status }) => status)),
    ).resolves.toStrictEqual([404, 404, 404, 404, 404, 404]);
  });

  it("retires bytes when either a screenshot or its entry is removed", async () => {
    expect((await send("POST", `${imagePath}/remove`, undefined)).status).toBe(
      200,
    );
    expect((await get(imagePath)).status).toBe(404);
    expect((await send("POST", `${entry}/remove`, { version: 1 })).status).toBe(
      200,
    );
    expect((await get(secondImage.url)).status).toBe(404);

    await expect(call(list)).resolves.toMatchObject({ body: { items: [] } });
  });
});
