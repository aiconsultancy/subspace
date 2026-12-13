import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import type { SelectedDatabase } from "../src/db/selected";
import {
  addEvidence,
  addEvidenceImage,
  listEvidence,
  removeEvidence,
  removeEvidenceImage,
  writeIssueEvidenceWith,
} from "../src/issue-evidence";
import type { Storage } from "../src/storage";
import { reserveIssueEvidenceImage } from "../src/stores/issue-evidence/policy";
import { type EvidenceHarness, png, testEvidenceOnBothEngines } from "./issue-evidence-harness";

function retryScenarios(open: () => Promise<EvidenceHarness>) {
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

  test("replays concurrent evidence adds per caller and keeps the first request's fields", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const person = await h.member(f.person);
    const body = { title: "First request", idempotencyKey: "evidence:check" };
    const [first, concurrent] = await h.run(
      Effect.all([addEvidence(admin, f.issue, body), addEvidence(admin, f.issue, body)], {
        concurrency: "unbounded",
      }),
    );
    expect(concurrent).toEqual(first);
    expect(await h.run(addEvidence(admin, f.identifier, { ...body, title: "Different" }))).toEqual(
      first,
    );
    const independent = await h.run(addEvidence(person, f.issue, body));
    expect(independent.id).not.toBe(first.id);
    expect(await h.entries(f.issue)).toHaveLength(2);
    expect((await h.activity(f.issue)).map(({ data }) => data)).toEqual(
      expect.arrayContaining([{ evidenceId: first.id }, { evidenceId: independent.id }]),
    );
    expect(await h.activity(f.issue)).toHaveLength(2);
    await h.run(removeEvidence(admin, f.issue, first.id, first.version));
    expect(await refuse(addEvidence(admin, f.issue, body))).toMatchObject({
      status: 410,
      type: "urn:subspace:problem:evidence-removed",
      detail: "The evidence this request added has since been removed.",
    });
    expect(await h.entries(f.issue)).toHaveLength(2);
    expect(await h.activity(f.issue)).toHaveLength(3);
  }, 30_000);

  test("replays the original screenshot at capacity and scopes its key to the uploader and entry", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const person = await h.member(f.person);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Screenshots" }));
    const otherEntry = await h.run(addEvidence(admin, f.issue, { title: "Other screenshots" }));
    const file = await shot();
    const different = await shot("different.png");
    const key = "screenshot:check";
    const first = await h.run(addEvidenceImage(admin, f.issue, entry.id, file, key));
    expect(first).toMatchObject({ mediaRevision: 1, media: [{ id: first.id }] });
    const independent = await h.run(addEvidenceImage(person, f.issue, entry.id, different, key));
    expect(independent.id).not.toBe(first.id);
    const other = await h.run(addEvidenceImage(admin, f.issue, otherEntry.id, file, key));
    expect(other.id).not.toBe(first.id);
    const others = Array.from({ length: 10 }, () =>
      addEvidenceImage(admin, f.issue, entry.id, file),
    );
    await h.run(Effect.all(others, { concurrency: 4 }));
    const replay = await h.run(addEvidenceImage(admin, f.issue, entry.id, different, key));
    const current = (await h.run(listEvidence(admin, f.issue, {}))).items.find(
      ({ id }) => id === entry.id,
    )!;
    expect(replay).toMatchObject({
      id: first.id,
      fileName: first.fileName,
      mediaRevision: 12,
      media: current.media,
    });
    expect(replay.media).toHaveLength(12);
    expect(await refuse(addEvidenceImage(admin, f.issue, entry.id, file, "new-key"))).toMatchObject(
      { status: 409 },
    );
    expect(await h.uploads(f.issue)).toHaveLength(13);
    expect(
      (await h.activity(f.issue)).filter(({ kind }) => kind === "evidence.edited"),
    ).toHaveLength(13);
    const read = await h.run(listEvidence(person, f.issue, {}));
    const media = read.items.find(({ id }) => id === entry.id)?.media;
    expect(media?.find(({ id }) => id === first.id)).not.toHaveProperty("idempotencyKey");
    expect(media?.find(({ id }) => id === independent.id)).toHaveProperty("idempotencyKey", key);
  }, 60_000);

  test("refuses an in-flight replay and releases the same key once the reservation expires", async () => {
    const { issue, admin: userId } = h.fixture;
    const admin = await h.member(userId);
    const entry = await h.run(addEvidence(admin, issue, { title: "Screens" }));
    const key = "upload:pending";
    const reservation = await h.run(
      writeIssueEvidenceWith((store) =>
        reserveIssueEvidenceImage(
          store,
          admin,
          issue,
          entry.id,
          {
            name: "pending.png",
            contentType: "image/png",
            sizeBytes: png.length,
            sha256: "0".repeat(64),
          },
          key,
        ),
      ),
    );
    expect(reservation).toEqual({ kind: "reserved", row: expect.any(Object) });
    if (reservation.kind !== "reserved") throw new Error("Expected a new reservation.");
    const pending = reservation.row;

    expect(await refuse(addEvidenceImage(admin, issue, entry.id, await shot(), key))).toMatchObject(
      {
        status: 409,
        type: "urn:subspace:problem:upload-in-progress",
      },
    );
    expect(await h.uploads(issue)).toMatchObject([{ id: pending.id, state: "pending" }]);
    expect(await h.activity(issue)).toHaveLength(1);
    await h.ageUpload(pending.id);
    const retried = await h.run(addEvidenceImage(admin, issue, entry.id, await shot(), key));
    expect(retried.id).not.toBe(pending.id);
    expect(retried.mediaRevision).toBe(1);
    expect(await h.uploads(issue)).toMatchObject([
      { id: pending.id, state: "deleted" },
      { id: retried.id, state: "ready" },
    ]);
  });

  test("a failed screenshot releases its key and a published removal keeps it", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Screens" }));
    const key = "upload:retry";
    const file = await shot();
    await h.failActivity("evidence.edited");
    try {
      const exit = await h.run(Effect.exit(addEvidenceImage(admin, f.issue, entry.id, file, key)));
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await h.restoreActivity();
    }
    expect((await h.uploads(f.issue)).map(({ state }) => state)).toEqual(["deleted"]);
    expect((await h.run(listEvidence(admin, f.issue, {}))).items[0]!.media).toEqual([]);
    expect((await h.activity(f.issue)).map(({ kind }) => kind)).toEqual(["evidence.added"]);

    const retried = await h.run(addEvidenceImage(admin, f.issue, entry.id, file, key));
    expect(retried.mediaRevision).toBe(1);
    const removed = await h.run(removeEvidenceImage(admin, f.issue, entry.id, retried.id));
    expect(removed).toMatchObject({ mediaRevision: 2, media: [] });
    expect(await refuse(addEvidenceImage(admin, f.issue, entry.id, file, key))).toMatchObject({
      status: 410,
      type: "urn:subspace:problem:evidence-removed",
    });
    expect((await h.run(listEvidence(admin, f.issue, {}))).items[0]).toEqual(removed);
    expect(await h.uploads(f.issue)).toHaveLength(2);
    expect(await h.activity(f.issue)).toHaveLength(3);
  }, 60_000);

  test("replays a keyed add only on its own issue, by UUID or key", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const body = { title: "On its own issue", idempotencyKey: "evidence:issue" };
    const first = await h.run(addEvidence(admin, f.identifier, body));
    expect(await h.run(addEvidence(admin, f.issue, body))).toEqual(first);
    expect(await h.run(addEvidence(admin, f.identifier.toLowerCase(), body))).toEqual(first);
    expect(await refuse(addEvidence(admin, f.otherIssue, body))).toMatchObject({
      status: 409,
      type: "urn:subspace:problem:idempotency-key-reused",
    });
    expect(await refuse(addEvidence(admin, "EVI-2", body))).toMatchObject({ status: 409 });
    expect(await h.entries(f.otherIssue)).toEqual([]);
    expect(await h.activity(f.otherIssue)).toEqual([]);
    expect(await h.entries(f.issue)).toHaveLength(1);
    // The requested issue is checked first: an issue the caller cannot see is not found.
    expect(await refuse(addEvidence(admin, "EVI-404", body))).toMatchObject({
      status: 404,
      type: "urn:subspace:problem:issue-not-found",
    });
  });

  test("looks up a screenshot retry before the checks a fresh upload needs", async () => {
    const f = h.fixture;
    const captain = await h.member(f.captain);
    const other = await h.member(f.otherCaptain);
    const entry = await h.run(addEvidence(captain, f.issue, { title: "Captain's screens" }));
    const file = await shot();
    const key = "screenshot:order";
    const published = await h.run(addEvidenceImage(captain, f.issue, entry.id, file, key));
    // Another agent may not add to the entry, with or without a key of its own.
    const forbidden = { status: 403, detail: "An agent may change only the evidence it added." };
    expect(await refuse(addEvidenceImage(other, f.issue, entry.id, file, key))).toMatchObject(
      forbidden,
    );
    expect(await refuse(addEvidenceImage(other, f.issue, entry.id, file))).toMatchObject(forbidden);
    await h.run(removeEvidence(captain, f.issue, entry.id, entry.version));
    // Once the entry is removed, its uploader's retry learns the screenshot was removed, and any
    // other upload, keyed or not, finds no entry.
    expect(await refuse(addEvidenceImage(captain, f.issue, entry.id, file, key))).toMatchObject({
      status: 410,
      type: "urn:subspace:problem:evidence-removed",
    });
    const missing = { status: 404, type: "urn:subspace:problem:evidence-not-found" };
    for (const retry of [
      addEvidenceImage(other, f.issue, entry.id, file, key),
      addEvidenceImage(other, f.issue, entry.id, file),
      addEvidenceImage(captain, f.issue, entry.id, file, "screenshot:fresh"),
    ])
      expect(await refuse(retry)).toMatchObject(missing);
    expect(await h.uploads(f.issue)).toMatchObject([{ id: published.id, state: "deleted" }]);
  }, 30_000);

  test("each screenshot transition advances the media revision and answers with its result", async () => {
    const f = h.fixture;
    const admin = await h.member(f.admin);
    const entry = await h.run(addEvidence(admin, f.issue, { title: "Transitions" }));
    const first = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot(), "shot:1"));
    const second = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot(), "shot:2"));
    expect(second).toMatchObject({
      mediaRevision: 2,
      media: [{ id: first.id }, { id: second.id }],
    });
    const reservation = await h.run(
      writeIssueEvidenceWith((store) =>
        reserveIssueEvidenceImage(
          store,
          admin,
          f.issue,
          entry.id,
          {
            name: "pending.png",
            contentType: "image/png",
            sizeBytes: png.length,
            sha256: "0".repeat(64),
          },
          "shot:pending",
        ),
      ),
    );
    if (reservation.kind !== "reserved") throw new Error("Expected a new reservation.");

    const afterRemoval = await h.run(removeEvidenceImage(admin, f.issue, entry.id, first.id));
    expect(afterRemoval).toMatchObject({ mediaRevision: 3, media: [{ id: second.id }] });
    expect(await refuse(removeEvidenceImage(admin, f.issue, entry.id, first.id))).toMatchObject({
      status: 404,
      type: "urn:subspace:problem:evidence-image-not-found",
    });
    // A pending screenshot is not removable on its own.
    expect(
      await refuse(removeEvidenceImage(admin, f.issue, entry.id, reservation.row.id)),
    ).toMatchObject({ status: 404 });

    const removed = await h.run(removeEvidence(admin, f.issue, entry.id, entry.version));
    // Only the one ready screenshot left counts towards the revision.
    expect(removed).toMatchObject({ mediaRevision: 4, media: [], version: entry.version + 1 });
    expect(await h.uploads(f.issue)).toMatchObject([
      { id: first.id, state: "deleted" },
      { id: second.id, state: "deleted" },
      { id: reservation.row.id, state: "deleted" },
    ]);
    // Deletion keeps a published screenshot's key and releases a pending one's.
    expect(await h.uploadKeys(f.issue)).toEqual({
      [first.id]: "shot:1",
      [second.id]: "shot:2",
      [reservation.row.id]: null,
    });
    expect((await h.activity(f.issue)).map(({ kind }) => kind)).toEqual([
      "evidence.added",
      "evidence.edited",
      "evidence.edited",
      "evidence.edited",
      "evidence.removed",
    ]);
  }, 30_000);
}

testEvidenceOnBothEngines("issue evidence retries", retryScenarios);
