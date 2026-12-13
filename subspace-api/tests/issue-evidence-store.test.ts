import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";
import type { HttpServerResponse } from "effect/http";
import type { SelectedDatabase } from "../src/db/selected";
import {
  addEvidence,
  addEvidenceFromUploads,
  addEvidenceImage,
  editEvidence,
  editEvidenceFromUploads,
  evidenceImageBytes,
  listEvidence,
  removeEvidence,
  removeEvidenceImage,
} from "../src/issue-evidence";
import { AddIssueEvidence } from "../src/issue-evidence-model";
import {
  addFile,
  addImage,
  createChatUpload,
  deleteMedia,
  issueBytes,
  listAttachments,
  listFiles,
  listImages,
  listRemovedFiles,
  mediaTextRange,
  restoreFile,
  shareAttachment,
  viewImage,
} from "../src/media";
import { moveIssue, previewMove } from "../src/moves";
import { Storage, uploadObjectKey } from "../src/storage";
import {
  type EvidenceHarness,
  id,
  png,
  sorted,
  testEvidenceOnBothEngines,
} from "./issue-evidence-harness";

const notes = Buffer.from("Release notes for the example project.\n");

function bodyBytes(response: HttpServerResponse.HttpServerResponse) {
  if (response.body._tag !== "Uint8Array") throw new Error("The response does not carry bytes.");
  return Buffer.from(response.body.body);
}

function evidenceScenarios(open: () => Promise<EvidenceHarness>) {
  let h: EvidenceHarness;
  let refuse: <A, E>(program: Effect.Effect<A, E, SelectedDatabase | Storage>) => Promise<E>;
  beforeEach(async () => {
    h = await open();
    refuse = (program) => h.run(Effect.flip(program));
  });
  afterEach(async () => {
    await h.close();
  });

  const shot = (name = "screenshot.png") => h.file(name, "image/png", png);

  test("adds, edits, lists and removes entries, each with activity, audit and an event", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    await h.subscribe(f.person);
    await h.setLastActivityAt(1000);
    expect(await h.run(listEvidence(admin, f.identifier, {}))).toEqual({
      items: [],
      nextCursor: null,
    });

    const added = await h.run(
      // Decoded as the route decodes it: a blank note is none and the commit is lower case.
      addEvidence(
        admin,
        f.identifier,
        Schema.decodeUnknownSync(AddIssueEvidence)({
          title: "  Checkout works on mobile ",
          note: "   ",
          pullRequestUrl: "https://example.com/acme/shop/pull/12",
          commitSha: "ABCDEF1234",
        }),
      ),
    );
    expect(added).toMatchObject({
      issueId: f.issue,
      title: "Checkout works on mobile",
      note: null,
      media: [],
      pullRequestUrl: "https://example.com/acme/shop/pull/12",
      commitSha: "abcdef1234",
      createdBy: { userId: f.admin },
      updatedBy: null,
      relayedCrew: null,
      source: "rest",
      version: 1,
      canEdit: true,
    });
    expect(await h.lastActivityAt(f.issue)).toBeGreaterThan(1000);

    const edited = await h.run(
      editEvidence(admin, f.issue, added.id.toUpperCase(), {
        version: 1,
        note: "Tested on two phones.",
        commitSha: null,
      }),
    );
    expect(edited).toMatchObject({
      note: "Tested on two phones.",
      commitSha: null,
      version: 2,
      updatedBy: { userId: f.admin },
    });
    // The same values again change nothing and record nothing.
    const unchanged = await h.run(
      editEvidence(admin, f.issue, added.id, { version: 2, note: "Tested on two phones." }),
    );
    expect(unchanged).toMatchObject({ version: 2 });
    expect(await refuse(editEvidence(admin, f.issue, added.id, { version: 2 }))).toMatchObject({
      status: 400,
      detail: "Supply a field to change.",
    });

    const removed = await h.run(removeEvidence(admin, f.identifier, added.id, 2));
    expect(removed).toMatchObject({ id: added.id, version: 3, media: [], canEdit: false });
    expect((await h.run(listEvidence(admin, f.identifier, {}))).items).toEqual([]);
    expect(await h.entries(f.issue)).toEqual([
      { id: added.id, version: 3, removed: true, removedById: f.admin },
    ]);
    expect(
      await refuse(editEvidence(admin, f.issue, added.id, { version: 3, title: "Late" })),
    ).toMatchObject({
      status: 404,
      detail: "Evidence not found.",
    });

    const activity = await h.activity(f.issue);
    expect(activity.map(({ kind }) => kind)).toEqual([
      "evidence.added",
      "evidence.edited",
      "evidence.removed",
    ]);
    // Activity data holds identifiers only, never the entry's text.
    expect(activity.map(({ data }) => data)).toEqual([
      { evidenceId: added.id },
      { evidenceId: added.id },
      { evidenceId: added.id },
    ]);
    expect(await h.audits(f.issue)).toEqual([
      "evidence.added",
      "evidence.edited",
      "evidence.removed",
    ]);
    // Evidence sends no inbox notification, even to a subscriber.
    expect(await h.notifications(f.issue)).toBe(0);
    const events = await h.events(f.issue);
    expect(events.map(({ action }) => action)).toEqual([
      "issueUpdated",
      "issueUpdated",
      "issueUpdated",
    ]);
    for (const [index, event] of events.entries())
      if (event.auditVisible !== null) expect(event.auditVisible).toBeGreaterThanOrEqual(index + 1);
  }, 60_000);

  test("pages live entries newest first", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const titles = ["First", "Second", "Third"];
    for (const title of titles) {
      // SQLite keeps milliseconds, and entries in the same one are ordered by their random UUIDs.
      await Bun.sleep(2);
      await h.run(addEvidence(admin, f.issue, { title }));
    }
    const first = await h.run(listEvidence(admin, f.identifier, { limit: 2 }));
    expect(first.items.map(({ title }) => title)).toEqual(["Third", "Second"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await h.run(
      listEvidence(admin, f.identifier, { limit: 2, cursor: first.nextCursor! }),
    );
    expect(second).toMatchObject({ items: [{ title: "First" }], nextCursor: null });
    expect(
      await refuse(listEvidence(admin, f.identifier, { cursor: "not-a-cursor" })),
    ).toMatchObject({ status: 400 });
  }, 60_000);

  test("refuses a stale version with the current one, writing nothing", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Before" }));
    await h.run(editEvidence(admin, f.issue, entry.id, { version: 1, title: "After" }));
    const activity = await h.activity(f.issue);
    const events = (await h.events(f.issue)).length;

    expect(
      await refuse(editEvidence(admin, f.issue, entry.id, { version: 1, title: "Stale" })),
    ).toMatchObject({ status: 409, detail: "The evidence version is stale.", currentVersion: 2 });
    expect(await refuse(removeEvidence(admin, f.issue, entry.id, 1))).toMatchObject({
      status: 409,
      currentVersion: 2,
    });
    expect((await h.run(listEvidence(admin, f.issue, {}))).items).toMatchObject([
      { title: "After", version: 2 },
    ]);
    expect(await h.activity(f.issue)).toEqual(activity);
    expect((await h.events(f.issue)).length).toBe(events);
  }, 60_000);

  test("refuses every write to an archived issue or project, and shows entries read-only", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Kept" }));
    const image = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot()));
    const before = { entries: await h.entries(f.issue), uploads: await h.uploads(f.issue) };
    const refusedWhileArchived = async () => {
      const detail = "Unarchive the issue and project before changing evidence.";
      expect(await refuse(addEvidence(admin, f.issue, { title: "Late" }))).toMatchObject({
        status: 409,
        detail,
      });
      expect(
        await refuse(editEvidence(admin, f.issue, entry.id, { version: 1, title: "Late" })),
      ).toMatchObject({ status: 409, detail });
      expect(await refuse(removeEvidence(admin, f.issue, entry.id, 1))).toMatchObject({
        status: 409,
      });
      expect(await refuse(addEvidenceImage(admin, f.issue, entry.id, await shot()))).toMatchObject({
        status: 409,
      });
      expect(await refuse(removeEvidenceImage(admin, f.issue, entry.id, image.id))).toMatchObject({
        status: 409,
      });
      expect((await h.run(listEvidence(admin, f.issue, {}))).items).toMatchObject([
        { id: entry.id, canEdit: false, media: [{ id: image.id }] },
      ]);
      expect(await h.entries(f.issue)).toEqual(before.entries);
      expect(await h.uploads(f.issue)).toEqual(before.uploads);
    };

    await h.setIssueArchived(true);
    await refusedWhileArchived();
    await h.setIssueArchived(false);
    await h.setProjectArchived(true);
    await refusedWhileArchived();
    await h.setProjectArchived(false);

    await h.run(addEvidence(admin, f.issue, { title: "Resumed" }));
    expect(await h.entries(f.issue)).toHaveLength(2);
  }, 60_000);

  test("a failed activity write rolls back the entry and publishes nothing", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    await h.setLastActivityAt(1000);
    await h.failActivity("evidence.added");
    try {
      const exit = await h.run(Effect.exit(addEvidence(admin, f.issue, { title: "Lost" })));
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await h.restoreActivity();
    }
    expect(await h.entries(f.issue)).toEqual([]);
    expect(await h.activity(f.issue)).toEqual([]);
    expect(await h.audits(f.issue)).toEqual([]);
    expect(await h.events(f.issue)).toEqual([]);
    expect(await h.lastActivityAt(f.issue)).toBe(1000);
  }, 60_000);

  test("a screenshot whose publication fails is discarded and holds no place", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Screens" }));
    await h.failActivity("evidence.edited");
    try {
      const exit = await h.run(
        Effect.exit(addEvidenceImage(admin, f.issue, entry.id, await shot())),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await h.restoreActivity();
    }
    expect((await h.uploads(f.issue)).map(({ state }) => state)).toEqual(["deleted"]);
    expect((await h.run(listEvidence(admin, f.issue, {}))).items[0]!.media).toEqual([]);
    expect((await h.activity(f.issue)).map(({ kind }) => kind)).toEqual(["evidence.added"]);
  }, 60_000);

  test("a failed MCP activity write rolls back text, screenshots and staged blobs", async () => {
    const { issue, org, admin: userId } = h.fixture;
    const admin = { ...(await h.member(userId)), source: "mcp" as const };
    const { reference } = await h.run(
      createChatUpload(admin, {
        uploadId: id(),
        fileName: "proof.png",
        contentType: "image/png",
        base64: png.toString("base64"),
      }),
    );
    const expectBlobGone = async (id: string) => {
      const storage = await h.run(Storage);
      await expect(storage.get(uploadObjectKey({ id, organisationId: org }))).rejects.toMatchObject(
        {
          code: "ENOENT",
        },
      );
    };

    await h.failActivity("evidence.added");
    try {
      const exit = await h.run(
        Effect.exit(addEvidenceFromUploads(admin, issue, { title: "Failed add" }, [reference])),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await h.restoreActivity();
    }
    expect(await h.entries(issue)).toEqual([]);
    expect(await h.activity(issue)).toEqual([]);
    const [failedAdd] = await h.uploads(issue);
    expect(failedAdd).toMatchObject({ state: "deleted", evidenceId: null });
    await expectBlobGone(failedAdd!.id);

    const entry = await h.run(
      addEvidenceFromUploads(admin, issue, { title: "Original" }, [reference]),
    );
    const before = await h.activity(issue);
    const original = entry.media[0]!;
    await h.failActivity("evidence.edited");
    try {
      const exit = await h.run(
        Effect.exit(
          editEvidenceFromUploads(
            admin,
            issue,
            entry.id,
            { version: entry.version, title: "Failed edit" },
            [reference],
            [original.id],
          ),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await h.restoreActivity();
    }
    expect((await h.run(listEvidence(admin, issue, {}))).items).toEqual([entry]);
    expect(await h.activity(issue)).toEqual(before);
    const failedEdit = (await h.uploads(issue)).find(
      ({ id }) => id !== original.id && id !== failedAdd!.id,
    );
    expect(failedEdit).toMatchObject({ state: "deleted", evidenceId: entry.id });
    await expectBlobGone(failedEdit!.id);
  }, 60_000);

  test("refuses another organisation's member without reading or writing", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const stranger = await h.member(f.stranger);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Private" }));
    const image = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot()));
    const audits = await h.audits(f.issue);

    for (const program of [
      listEvidence(stranger, f.issue, {}),
      addEvidence(stranger, f.issue, { title: "Intruder" }),
      editEvidence(stranger, f.issue, entry.id, { version: 1, title: "Intruder" }),
      removeEvidence(stranger, f.issue, entry.id, 1),
      removeEvidenceImage(stranger, f.issue, entry.id, image.id),
    ])
      expect(
        await refuse(program as Effect.Effect<unknown, unknown, SelectedDatabase | Storage>),
      ).toMatchObject({
        status: 404,
      });
    expect(await refuse(evidenceImageBytes(stranger, f.issue, entry.id, image.id))).toMatchObject({
      status: 404,
    });
    expect(await refuse(addEvidenceImage(stranger, f.issue, entry.id, await shot()))).toMatchObject(
      { status: 404 },
    );
    expect(await h.audits(f.issue)).toEqual(audits);
    expect(await h.entries(f.issue)).toHaveLength(1);
  }, 60_000);

  test("an agent changes only its own entries; a person with write access changes any", async () => {
    const f = h.fixture;
    const captain = await h.member(f.captain);
    const other = await h.member(f.otherCaptain);
    const person = await h.member(f.person);
    const crew = { name: "Crew Member", model: "example-model" };
    const entry = await h.run(
      addEvidence({ ...captain, source: "mcp", relayedCrew: crew }, f.issue, {
        title: "Captain's check",
      }),
    );
    expect(entry).toMatchObject({
      createdBy: { userId: f.captain },
      relayedCrew: crew,
      source: "mcp",
      canEdit: true,
    });
    const image = await h.run(addEvidenceImage(captain, f.issue, entry.id, await shot()));

    const forbidden = { status: 403, detail: "An agent may change only the evidence it added." };
    expect(
      await refuse(editEvidence(other, f.issue, entry.id, { version: 1, title: "Taken" })),
    ).toMatchObject(forbidden);
    expect(await refuse(removeEvidence(other, f.issue, entry.id, 1))).toMatchObject(forbidden);
    expect(await refuse(addEvidenceImage(other, f.issue, entry.id, await shot()))).toMatchObject(
      forbidden,
    );
    expect(await refuse(removeEvidenceImage(other, f.issue, entry.id, image.id))).toMatchObject(
      forbidden,
    );
    expect((await h.run(listEvidence(other, f.issue, {}))).items).toMatchObject([
      { id: entry.id, canEdit: false },
    ]);
    // Any member may read the screenshot.
    expect(bodyBytes(await h.run(evidenceImageBytes(other, f.issue, entry.id, image.id)))).toEqual(
      png,
    );

    expect((await h.run(listEvidence(person, f.issue, {}))).items[0]).toMatchObject({
      canEdit: true,
    });
    expect(
      await h.run(editEvidence(person, f.issue, entry.id, { version: 1, title: "Reviewed" })),
    ).toMatchObject({ version: 2, updatedBy: { userId: f.person } });
    const first = (await h.activity(f.issue))[0]!;
    expect(first).toMatchObject({ kind: "evidence.added", source: "mcp" });
  }, 60_000);

  test("stores, serves and removes screenshots with activity, apart from the entry version", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Screens" }));
    const first = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot("before.png")));
    const second = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot("after.png")));
    expect(first).toMatchObject({
      fileName: "before.png",
      contentType: "image/png",
      sizeBytes: png.length,
      url: `/api/v1/issues/${f.issue}/evidence/${entry.id}/images/${first.id}`,
    });
    const listed = (await h.run(listEvidence(admin, f.issue, {}))).items[0]!;
    expect(listed.version).toBe(1);
    expect(listed.media.map(({ id }) => id)).toEqual([first.id, second.id]);

    const served = await h.run(evidenceImageBytes(admin, f.identifier, entry.id, first.id));
    expect(bodyBytes(served)).toEqual(png);
    // The same headers and checks as an issue image.
    const issueImage = await h.run(addImage(admin, f.issue, await shot("diagram.png")));
    const imageResponse = await h.run(issueBytes(admin, issueImage.id, "image"));
    expect(served.headers["x-content-type-options"]).toBe("nosniff");
    expect(Object.keys(served.headers).sort()).toEqual(Object.keys(imageResponse.headers).sort());
    expect(served.headers["content-type"]).toBe(imageResponse.headers["content-type"]);

    // A screenshot is found only under its own entry.
    const elsewhere = await h.run(addEvidence(admin, f.issue, { title: "Elsewhere" }));
    expect(await refuse(evidenceImageBytes(admin, f.issue, elsewhere.id, first.id))).toMatchObject({
      status: 404,
      detail: "Evidence screenshot not found.",
    });

    const after = await h.run(removeEvidenceImage(admin, f.issue, entry.id, first.id));
    expect(after).toMatchObject({ version: 1, media: [{ id: second.id }] });
    expect(await refuse(evidenceImageBytes(admin, f.issue, entry.id, first.id))).toMatchObject({
      status: 404,
    });
    expect(await refuse(removeEvidenceImage(admin, f.issue, entry.id, first.id))).toMatchObject({
      status: 404,
      detail: "Evidence screenshot not found.",
    });

    const kinds = (await h.activity(f.issue)).filter(({ kind }) => kind.startsWith("evidence."));
    expect(kinds.map(({ data }) => data)).toEqual([
      { evidenceId: entry.id },
      { evidenceId: entry.id, addedMediaId: first.id },
      { evidenceId: entry.id, addedMediaId: second.id },
      { evidenceId: elsewhere.id },
      { evidenceId: entry.id, removedMediaId: first.id },
    ]);

    // Removing the entry stops serving its remaining screenshot and marks it for cleanup.
    await h.run(removeEvidence(admin, f.issue, entry.id, 1));
    expect(await refuse(evidenceImageBytes(admin, f.issue, entry.id, second.id))).toMatchObject({
      status: 404,
    });
    const evidenceUploads = (await h.uploads(f.issue)).filter(({ kind }) => kind === "evidence");
    expect(evidenceUploads.map(({ state }) => state)).toEqual(["deleted", "deleted"]);
  }, 60_000);

  test("refuses a file that is not a PNG, JPEG, GIF or WebP image", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Screens" }));
    expect(
      await refuse(
        addEvidenceImage(admin, f.issue, entry.id, await h.file("notes.txt", "text/plain", notes)),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      await refuse(
        addEvidenceImage(admin, f.issue, entry.id, await h.file("fake.png", "image/png", notes)),
      ),
    ).toMatchObject({ status: 400 });
    expect(await h.uploads(f.issue)).toEqual([]);
  }, 60_000);

  test("parallel uploads fill an entry to 12 screenshots and refuse the rest", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Many screens" }));
    const files = await Promise.all(
      Array.from({ length: 14 }, (_, index) => shot(`screen-${index}.png`)),
    );
    const results = await h.run(
      Effect.all(
        files.map((file) => Effect.exit(addEvidenceImage(admin, f.issue, entry.id, file))),
        { concurrency: "unbounded" },
      ),
    );
    expect(results.filter(Exit.isSuccess)).toHaveLength(12);
    const failures = results.filter(Exit.isFailure);
    expect(failures).toHaveLength(2);
    for (const failure of failures)
      expect(JSON.stringify(failure.cause)).toContain(
        "An evidence entry can have at most 12 screenshots.",
      );
    expect((await h.run(listEvidence(admin, f.issue, {}))).items[0]!.media).toHaveLength(12);
    expect(
      (await h.uploads(f.issue)).filter(({ state }) => state === "ready" || state === "pending"),
    ).toHaveLength(12);
    expect(await refuse(addEvidenceImage(admin, f.issue, entry.id, await shot()))).toMatchObject({
      status: 409,
      detail: "An evidence entry can have at most 12 screenshots.",
    });
  }, 120_000);

  test("evidence screenshots never appear as attachments, and evidence never returns one", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Separate" }));
    const evidence = await h.run(
      addEvidenceImage(admin, f.issue, entry.id, await shot(), "separation"),
    );
    const image = await h.run(addImage(admin, f.issue, await shot("diagram.png")));
    const file = await h.run(
      addFile(admin, f.issue, await h.file("notes.txt", "text/plain", notes)),
    );
    const removedFile = await h.run(
      addFile(admin, f.issue, await h.file("old.txt", "text/plain", notes)),
    );
    expect(await h.run(deleteMedia(admin, removedFile.mediaId, "file", true))).toBe(true);

    // The images, attachments and removed lists hold only attachments.
    expect((await h.run(listImages(admin, f.issue, {}))).items.map(({ id }) => id)).toEqual([
      image.id,
    ]);
    expect(
      sorted((await h.run(listFiles(admin, f.issue, {}))).items.map(({ mediaId }) => mediaId)),
    ).toEqual([file.mediaId]);
    expect(
      sorted(
        (await h.run(listAttachments(admin, f.issue, {}))).items.map(({ mediaId }) => mediaId),
      ),
    ).toEqual(sorted([image.id, file.mediaId]));
    expect(
      (await h.run(listRemovedFiles(admin, f.issue, {}))).items.map(({ mediaId }) => mediaId),
    ).toEqual([removedFile.mediaId]);

    // The attachment routes cannot read, view, share, remove, delete or restore one.
    const notFound = { status: 404 };
    for (const kind of [undefined, "image", "file"] as const)
      expect(await refuse(issueBytes(admin, evidence.id, kind))).toMatchObject(notFound);
    expect(await refuse(viewImage(admin, "attachment", evidence.id))).toMatchObject(notFound);
    expect(await refuse(mediaTextRange(admin, evidence.id, "attachment", 0, 100))).toMatchObject(
      notFound,
    );
    expect(await refuse(shareAttachment(admin, evidence.id, id()))).toMatchObject(notFound);
    expect(await refuse(deleteMedia(admin, evidence.id, "image"))).toMatchObject(notFound);
    expect(await refuse(deleteMedia(admin, evidence.id, "file", true))).toMatchObject(notFound);
    expect(await refuse(restoreFile(admin, f.issue, evidence.id))).toMatchObject(notFound);
    expect(
      bodyBytes(await h.run(evidenceImageBytes(admin, f.issue, entry.id, evidence.id))),
    ).toEqual(png);

    // Frontend design approval does not count one.
    expect(await h.designScreenshotReady(admin, [evidence.id])).toBe(false);
    expect(await h.designScreenshotReady(admin, [image.id])).toBe(true);

    // A description, comment or document cannot embed one.
    const linked = `![Diagram](subspace-media:${image.id})`;
    for (const reference of [
      `![Shot](subspace-media:${evidence.id})`,
      `[Shot](subspace-media:${evidence.id})`,
      `![Shot](/api/v1/issues/media/${evidence.id})`,
      `[Shot](/api/v1/issues/attachments/${evidence.id})`,
    ]) {
      const body = `${linked}\n${reference}`;
      expect(await h.embedded(admin, body, false)).toEqual([image.id]);
      expect(await h.embedded(admin, body, true)).toMatchObject({ status: 400 });
    }

    // Evidence never returns or removes an attachment.
    expect(
      (await h.run(listEvidence(admin, f.issue, {}))).items[0]!.media.map(({ id }) => id),
    ).toEqual([evidence.id]);
    for (const attachment of [image.id, file.mediaId]) {
      expect(await refuse(evidenceImageBytes(admin, f.issue, entry.id, attachment))).toMatchObject(
        notFound,
      );
      expect(await refuse(removeEvidenceImage(admin, f.issue, entry.id, attachment))).toMatchObject(
        notFound,
      );
    }
    expect((await h.run(listImages(admin, f.issue, {}))).items.map(({ id }) => id)).toEqual([
      image.id,
    ]);
  }, 60_000);

  test("moving the issue to another project carries its evidence and screenshots", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Travels" }));
    const image = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot()));
    const query = { destinationProjectId: f.destination, version: 1 };
    const preview = await h.run(previewMove(admin, f.identifier, query));
    const moved = await h.run(moveIssue(admin, f.identifier, { ...query, token: preview.token }));
    expect(moved.issue.identifier).toBe("DST-1");

    const items = (await h.run(listEvidence(admin, "DST-1", {}))).items;
    expect(items).toMatchObject([
      { id: entry.id, issueId: f.issue, media: [{ id: image.id, url: image.url }] },
    ]);
    expect(bodyBytes(await h.run(evidenceImageBytes(admin, "DST-1", entry.id, image.id)))).toEqual(
      png,
    );
  }, 60_000);
}

testEvidenceOnBothEngines("issue evidence", evidenceScenarios);
