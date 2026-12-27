import { describe, expect, it } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { sampleFiles } from "@/mocks/fixtures/files.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, get, send } from "@/test/mock-requests.ts";

import type { Attachment, IssueSummary } from "@/integrations/issues/types.ts";
import type { ProjectEvidence } from "@/integrations/project-evidence/types.ts";
import type { Page } from "@/lib/api/pages.ts";

const list = "/projects/PLAT/evidence";

describe("the project evidence mock", () => {
  it("checks sign-in and project scope and marks entries read-only for a viewer", async () => {
    expect((await get(list, null)).status).toBe(401);
    setPersona("viewer");
    const { body, status } = await call<ProjectEvidence>(list);

    expect(status).toBe(200);
    expect(
      body.items
        .flatMap(({ evidence }) => evidence)
        .every(({ canEdit }) => !canEdit),
    ).toBe(true);
    setPersona("waiting");
    await expect(call(list)).resolves.toMatchObject({
      status: 404,
      body: { detail: "Project not found." },
    });
  });

  it("keeps the complete group directory and counts on every page", async () => {
    const { body: first } = await call<ProjectEvidence>(
      `${list}?groupBy=milestone&limit=1`,
    );

    expect(first.items.map(({ identifier }) => identifier)).toStrictEqual([
      "PLAT-31",
    ]);
    expect(first.groups).toHaveLength(2);

    const { body: next } = await call<ProjectEvidence>(
      `${list}?groupBy=milestone&limit=1&cursor=${String(first.nextCursor)}`,
    );

    expect(next).toMatchObject({
      groups: first.groups,
      summary: first.summary,
    });
    expect(next.items.map(({ identifier }) => identifier)).toStrictEqual([
      "PLAT-3",
    ]);
  });

  it("ends with a page that has no cursor", async () => {
    const path = `${list}?groupBy=milestone&limit=2`;
    const { body: first } = await call<ProjectEvidence>(path);

    const { body: last } = await call<ProjectEvidence>(
      `${path}&cursor=${String(first.nextCursor)}`,
    );

    expect(last.items.map(({ identifier }) => identifier)).toStrictEqual([
      "PLAT-23",
      "PLAT-2",
    ]);
    expect(last.nextCursor).toBeNull();
  });

  it.each([
    "limit=0",
    "limit=201",
    "groupBy=state",
    "state=done",
    "addedBy=me",
    "cursor=1",
    "cursor=garbage",
    "cursor=",
  ])("rejects %s", async (query) => {
    expect((await get(`${list}?${query}`)).status).toBe(400);
  });

  it("rejects a continuation after a change that preserves counts and groups", async () => {
    const path = `${list}?groupBy=milestone&limit=1`;
    const { body: first } = await call<ProjectEvidence>(path);
    const issuePath = "/issues/PLAT-2";
    const { body: issue } = await call<IssueSummary>(issuePath);

    expect(first.nextCursor).not.toBeNull();
    expect(
      (
        await send("PATCH", issuePath, {
          version: issue.version,
          title: "An updated issue title",
        })
      ).status,
    ).toBe(200);
    await expect(
      call(`${path}&cursor=${String(first.nextCursor)}`),
    ).resolves.toMatchObject({
      status: 409,
      body: { type: "urn:subspace:problem:stale-cursor" },
    });
    await expect(call(path)).resolves.toMatchObject({
      status: 200,
      body: { summary: first.summary, groups: first.groups },
    });
  });

  it("applies state, author and note filters while keeping the completed gap count", async () => {
    const { body: all } = await call<ProjectEvidence>(list);

    const { body: people } = await call<ProjectEvidence>(
      `${list}?state=completed&addedBy=people&q=creating%20and%20editing`,
    );

    const { body: agents } = await call<ProjectEvidence>(
      `${list}?state=open&addedBy=agents`,
    );

    expect(all.summary).toMatchObject({ issuesWithEvidence: 4, entries: 4 });
    expect(people.items.map(({ identifier }) => identifier)).toStrictEqual([
      "PLAT-2",
    ]);
    expect(people.summary.completedWithoutEvidence).toBe(
      all.summary.completedWithoutEvidence,
    );
    expect(agents.items.map(({ identifier }) => identifier)).toStrictEqual([
      "PLAT-31",
      "PLAT-3",
    ]);
    expect(agents.summary.completedWithoutEvidence).toBe(0);
  });

  it("filters both ways on live evidence and matches the completed work gap", async () => {
    const { body: evidence } = await call<ProjectEvidence>(list);
    const done = "/issues?project=PLAT&stateType=completed&type=issue";

    const { body: withEvidence } = await call<Page<IssueSummary>>(
      `${done}&hasEvidence=true`,
    );

    const { body: withoutEvidence } = await call<Page<IssueSummary>>(
      `${done}&hasEvidence=false`,
    );

    expect(
      withEvidence.items.map(({ identifier }) => identifier),
    ).toStrictEqual(["PLAT-23", "PLAT-2"]);
    expect(withoutEvidence.items).toHaveLength(
      evidence.summary.completedWithoutEvidence,
    );
    expect(
      withoutEvidence.items.some(({ identifier }) => identifier === "PLAT-2"),
    ).toBe(false);
  });

  it("keeps the project previews and attachment listings separate in both directions", async () => {
    const { body: project } = await call<ProjectEvidence>(list);

    const { body: attachments } = await call<Page<Attachment>>(
      "/issues/PLAT-31/attachments",
    );

    const screenshotIds = project.items
      .find(({ identifier }) => identifier === "PLAT-31")
      ?.evidence.flatMap(({ media }) => media.map(({ id }) => id));

    const attachmentIds = attachments.items.map(({ mediaId }) => mediaId);

    const attachment = sampleFiles.find(
      ({ fileName }) => fileName === "dashboard-mock-up.png",
    );

    expect(attachmentIds).toContain(attachment?.id);
    expect(screenshotIds).toStrictEqual(
      issueEvidenceEntry.media.map(({ id }) => id),
    );
    expect(screenshotIds).not.toContain(attachment?.id);

    for (const { id, url } of issueEvidenceEntry.media) {
      expect(attachmentIds).not.toContain(id);
      expect((await get(url)).status).toBe(200);
    }
  });
});
