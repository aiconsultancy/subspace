import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Exit, Schema, Scope } from "effect";
import type { HttpServerResponse } from "effect/http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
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
import { localMedia } from "../src/issue-media";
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
import * as postgres from "../src/schema";
import { Storage, storage, uploadObjectKey } from "../src/storage";
import { humanApprovalStorePostgres } from "../src/stores/human-approvals/postgres";
import { humanApprovalReadsSqlite } from "../src/stores/human-approvals/sqlite";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { localMediaSqlite } from "../src/stores/issue-media/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One evidence fixture, seeded into a migrated SQLite file and a migrated PostgreSQL database.
// Every scenario runs the API's own operations through the selected database on both engines.

type PostgresRoot = Awaited<ReturnType<typeof isolatedDatabase>>;
type Run = <A, E>(program: Effect.Effect<A, E, SelectedDatabase | Storage>) => Promise<A>;
type Published = { readonly action: string; readonly auditVisible: number | null };
type Activity = { readonly kind: string; readonly source: string; readonly data: object };
type UploadState = {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly evidenceId: string | null;
};
type EntryState = {
  readonly id: string;
  readonly version: number;
  readonly removed: boolean;
  readonly removedById: string | null;
};

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly admin: string;
  readonly person: string;
  readonly captain: string;
  readonly otherCaptain: string;
  readonly stranger: string;
  readonly project: string;
  readonly destination: string;
  readonly issue: string;
  readonly identifier: string;
};

type Harness = {
  readonly fixture: Fixture;
  readonly run: Run;
  readonly member: (userId: string) => Promise<Member>;
  /** Writes bytes to a file of their own and describes it as an upload. */
  readonly file: (
    name: string,
    contentType: string,
    bytes: Buffer,
  ) => Promise<{ path: string; name: string; contentType: string }>;
  readonly activity: (issueId: string) => Promise<readonly Activity[]>;
  readonly audits: (issueId: string) => Promise<readonly string[]>;
  readonly events: (issueId: string) => Promise<readonly Published[]>;
  readonly entries: (issueId: string) => Promise<readonly EntryState[]>;
  readonly uploads: (issueId: string) => Promise<readonly UploadState[]>;
  readonly lastActivityAt: (issueId: string) => Promise<number>;
  /** Subscribes a person to the fixture issue, so any inbox activity on it would notify them. */
  readonly subscribe: (userId: string) => Promise<void>;
  readonly notifications: (issueId: string) => Promise<number>;
  readonly setIssueArchived: (archived: boolean) => Promise<void>;
  readonly setProjectArchived: (archived: boolean) => Promise<void>;
  readonly setLastActivityAt: (at: number) => Promise<void>;
  /** Makes every issue activity row of this kind fail, so the write that records it rolls back. */
  readonly failActivity: (kind: "evidence.added" | "evidence.edited") => Promise<void>;
  readonly restoreActivity: () => Promise<void>;
  /** Whether frontend design approval would count any of these images as ready screenshots. */
  readonly designScreenshotReady: (member: Member, ids: string[]) => Promise<boolean>;
  /**
   * The managed media a Markdown body may embed, dropping what it may not; or, when strict, the
   * refusal of a body that names anything else.
   */
  readonly embedded: (member: Member, body: string, strict: boolean) => Promise<unknown>;
  readonly close: () => Promise<void>;
};

const id = () => crypto.randomUUID();
const sorted = (values: readonly string[]) => [...values].sort();
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const notes = Buffer.from("Release notes for the example project.\n");
const timestamp = (value: unknown) => (value instanceof Date ? value.getTime() : Number(value));

function plan() {
  const f = {
    org: id(),
    otherOrg: id(),
    admin: id(),
    person: id(),
    captain: id(),
    otherCaptain: id(),
    stranger: id(),
    project: id(),
    destination: id(),
    issue: id(),
    identifier: "EVI-1",
  } satisfies Fixture;
  const state = id();
  const destinationState = id();
  const user = (userId: string, organisationId: string, displayName: string) => ({
    id: userId,
    organisationId,
    subject: `${userId}@example.com`,
    displayName,
  });
  const agent = (userId: string, displayName: string) => ({
    ...user(userId, f.org, displayName),
    agentRank: "captain" as const,
    agentFleet: "alpha",
    agentModel: "example-model",
    registeredById: f.admin,
  });
  const project = (projectId: string, key: string, defaultStateId: string) => ({
    id: projectId,
    organisationId: f.org,
    key,
    name: `${key} project`,
    leadId: f.admin,
    createdByUserId: f.admin,
    defaultStateId,
  });
  const backlog = (stateId: string, projectId: string) => ({
    id: stateId,
    organisationId: f.org,
    projectId,
    name: "Backlog",
    type: "backlog" as const,
    position: 0,
    isDefault: true,
  });
  return {
    fixture: f,
    organisations: [
      { id: f.org, provider: "dev" as const, externalId: `evidence-${f.org}` },
      { id: f.otherOrg, provider: "dev" as const, externalId: `evidence-${f.otherOrg}` },
    ],
    people: [
      { ...user(f.admin, f.org, "Ada Admin"), role: "admin" as const },
      user(f.person, f.org, "Bea Member"),
      user(f.stranger, f.otherOrg, "Sam Stranger"),
    ],
    agents: [agent(f.captain, "First Captain"), agent(f.otherCaptain, "Second Captain")],
    projects: [project(f.project, "EVI", state), project(f.destination, "DST", destinationState)],
    states: [backlog(state, f.project), backlog(destinationState, f.destination)],
    issue: {
      id: f.issue,
      organisationId: f.org,
      projectId: f.project,
      number: 1,
      identifier: f.identifier,
      title: "Show the work",
      summary: "An issue with evidence",
      stateId: state,
      createdById: f.admin,
    },
  };
}

async function blobFolder() {
  const root = await mkdtemp(join(tmpdir(), "subspace-evidence-"));
  const blobs = storage({ STORAGE_PATH: join(root, "blobs") });
  const file = async (name: string, contentType: string, bytes: Buffer) => {
    const path = join(root, `${id()}-${name}`);
    await writeFile(path, bytes);
    return { path, name, contentType };
  };
  return { blobs, file, drop: () => rm(root, { recursive: true, force: true }) };
}

function seedSqlite(db: SqliteDatabase, rows: ReturnType<typeof plan>) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    yield* db.insert(sqlite.users).values(rows.people);
    yield* db
      .insert(sqlite.users)
      .values(
        rows.agents.map((agent) => ({ ...agent, ...agentNameValues({ name: agent.displayName }) })),
      );
    yield* db.insert(sqlite.projects).values(rows.projects);
    yield* db
      .insert(sqlite.states)
      .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    yield* db.insert(sqlite.issues).values({ ...rows.issue, ...issueTextValues(rows.issue) });
  });
}

function seedPostgres(db: (typeof Database)["Service"], rows: ReturnType<typeof plan>) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.users).values([...rows.people, ...rows.agents]);
    yield* db.insert(postgres.projects).values(rows.projects);
    yield* db.insert(postgres.states).values(rows.states);
    yield* db.insert(postgres.issues).values(rows.issue);
  });
}

/** The embedded media IDs, or, for a strict read, the refusal it is expected to give. */
const embeddedOrRefused = <E, R>(
  found: Effect.Effect<readonly { readonly mediaId: string }[], E, R>,
  strict: boolean,
): Effect.Effect<unknown, unknown, R> =>
  strict
    ? Effect.flatMap(Effect.flip(found), (error) => Effect.succeed(error as unknown))
    : Effect.map(found, (rows) => rows.map(({ mediaId }) => mediaId));

const activityRow = (row: { kind: string; source: string; data: unknown }): Activity => ({
  kind: row.kind,
  source: row.source,
  data: typeof row.data === "string" ? (JSON.parse(row.data) as object) : (row.data as object),
});

async function sqliteHarness(): Promise<Harness> {
  const database = await isolatedSqliteDatabase();
  const { blobs, file, drop } = await blobFolder();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(database.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const rows = plan();
  await Effect.runPromise(seedSqlite(db, rows));
  // A second connection for the harness's own reads and set-up, as another process would be.
  const raw = new SqliteFile(database.path);
  raw.run("PRAGMA busy_timeout = 5000");
  const all = <T>(text: string, ...params: (string | number | null)[]) =>
    raw.query<T, (string | number | null)[]>(text).all(...params);
  const published: (Published & { readonly issueId: string })[] = [];
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => {
      const change = JSON.parse(payload) as { issueId: string; action: string };
      const [visible] = all<{ count: number }>(
        "SELECT count(*) AS count FROM audit_logs WHERE entity_id = ?",
        change.issueId,
      );
      published.push({ ...change, auditVisible: visible?.count ?? 0 });
    });
  const selected = { backend: "sqlite" as const, ...sqliteIssueActivity(db, publish) };
  const f = rows.fixture;
  return {
    fixture: f,
    run: (program) =>
      Effect.runPromise(
        program.pipe(
          Effect.provideService(SelectedDatabase, selected),
          Effect.provideService(Storage, blobs),
        ),
      ),
    member: async (userId) => {
      const [row] = await Effect.runPromise(
        db.select().from(sqlite.users).where(eq(sqlite.users.id, userId)),
      );
      return row!;
    },
    file,
    activity: async (issueId) =>
      all<{ kind: string; source: string; data: string }>(
        "SELECT kind, source, data FROM issue_activity WHERE issue_id = ? ORDER BY created_at, rowid",
        issueId,
      ).map(activityRow),
    audits: async (issueId) =>
      sorted(
        all<{ action: string }>("SELECT action FROM audit_logs WHERE entity_id = ?", issueId).map(
          (row) => row.action,
        ),
      ),
    events: async (issueId) => published.filter((change) => change.issueId === issueId),
    entries: async (issueId) =>
      all<{ id: string; version: number; removed_at: number | null; removed_by_id: string | null }>(
        "SELECT id, version, removed_at, removed_by_id FROM issue_evidence WHERE issue_id = ? ORDER BY created_at, id",
        issueId,
      ).map((row) => ({
        id: row.id,
        version: row.version,
        removed: row.removed_at !== null,
        removedById: row.removed_by_id,
      })),
    uploads: async (issueId) =>
      all<{ id: string; kind: string; state: string; evidence_id: string | null }>(
        "SELECT id, kind, state, evidence_id FROM uploads WHERE issue_id = ? ORDER BY created_at, id",
        issueId,
      ).map((row) => ({
        id: row.id,
        kind: row.kind,
        state: row.state,
        evidenceId: row.evidence_id,
      })),
    lastActivityAt: async (issueId) =>
      timestamp(
        all<{ at: number }>("SELECT last_activity_at AS at FROM issues WHERE id = ?", issueId)[0]
          ?.at,
      ),
    subscribe: async (userId) => {
      raw.run(
        "INSERT INTO issue_subscriptions (organisation_id, issue_id, user_id) VALUES (?, ?, ?)",
        [f.org, f.issue, userId],
      );
    },
    notifications: async (issueId) =>
      all<{ count: number }>(
        "SELECT count(*) AS count FROM issue_notifications WHERE issue_id = ?",
        issueId,
      )[0]!.count,
    setIssueArchived: async (archived) => {
      raw.run("UPDATE issues SET archived_at = ? WHERE id = ?", [
        archived ? Date.now() : null,
        f.issue,
      ]);
    },
    setProjectArchived: async (archived) => {
      raw.run("UPDATE projects SET archived_at = ? WHERE id = ?", [
        archived ? Date.now() : null,
        f.project,
      ]);
    },
    setLastActivityAt: async (at) => {
      raw.run("UPDATE issues SET last_activity_at = ? WHERE id = ?", [at, f.issue]);
    },
    failActivity: async (kind) => {
      raw.run(
        `CREATE TRIGGER fail_evidence_activity BEFORE INSERT ON issue_activity
           WHEN NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
      );
    },
    restoreActivity: async () => {
      raw.run("DROP TRIGGER fail_evidence_activity");
    },
    designScreenshotReady: (member, ids) =>
      Effect.runPromise(humanApprovalReadsSqlite(db, member).readyImage(f.issue, ids, false)),
    embedded: (member, body, strict) =>
      Effect.runPromise(
        embeddedOrRefused(localMediaSqlite(db, member, f.issue, body, strict), strict),
      ),
    close: async () => {
      raw.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await database.drop();
      await drop();
    },
  };
}

async function postgresHarness(root: PostgresRoot): Promise<Harness> {
  const { blobs, file, drop } = await blobFolder();
  const provided = <A, E>(effect: Effect.Effect<A, E, Database | SelectedDatabase | Storage>) =>
    Effect.runPromise(
      Effect.scoped(
        effect.pipe(
          Effect.provide(databaseLayer(root.url, 4)),
          Effect.provideService(Storage, blobs),
        ),
      ),
    );
  const rows = plan();
  await provided(Effect.flatMap(Database, (db) => seedPostgres(db, rows)));
  const listener = new Client({ connectionString: root.url });
  await listener.connect();
  await listener.query("LISTEN subspace_issues");
  const notified: (Published & { readonly issueId: string })[] = [];
  listener.on("notification", (message) => {
    if (message.channel !== "subspace_issues" || !message.payload) return;
    const change = JSON.parse(message.payload) as { issueId: string; action: string };
    notified.push({ issueId: change.issueId, action: change.action, auditVisible: null });
  });
  const all = async <T>(text: string, ...params: unknown[]) =>
    (await root.client.query(text, params)).rows as T[];
  const f = rows.fixture;
  return {
    fixture: f,
    run: provided,
    member: (userId) =>
      provided(
        Effect.flatMap(Database, (db) =>
          db.select().from(postgres.users).where(eq(postgres.users.id, userId)),
        ),
      ).then(([row]) => row!),
    file,
    activity: async (issueId) =>
      (
        await all<{ kind: string; source: string; data: object }>(
          "SELECT kind, source, data FROM issue_activity WHERE issue_id = $1 ORDER BY created_at, id",
          issueId,
        )
      ).map(activityRow),
    audits: async (issueId) =>
      sorted(
        (
          await all<{ action: string }>(
            "SELECT action FROM audit_logs WHERE entity_id = $1",
            issueId,
          )
        ).map((row) => row.action),
      ),
    events: async (issueId) => {
      // Notifications arrive after the commit that sent them, on a connection of their own.
      await Bun.sleep(150);
      return notified.filter((change) => change.issueId === issueId);
    },
    entries: async (issueId) =>
      (
        await all<{
          id: string;
          version: number;
          removed_at: Date | null;
          removed_by_id: string | null;
        }>(
          "SELECT id, version, removed_at, removed_by_id FROM issue_evidence WHERE issue_id = $1 ORDER BY created_at, id",
          issueId,
        )
      ).map((row) => ({
        id: row.id,
        version: row.version,
        removed: row.removed_at !== null,
        removedById: row.removed_by_id,
      })),
    uploads: async (issueId) =>
      (
        await all<{ id: string; kind: string; state: string; evidence_id: string | null }>(
          "SELECT id, kind, state, evidence_id FROM uploads WHERE issue_id = $1 ORDER BY created_at, id",
          issueId,
        )
      ).map((row) => ({
        id: row.id,
        kind: row.kind,
        state: row.state,
        evidenceId: row.evidence_id,
      })),
    lastActivityAt: async (issueId) =>
      timestamp(
        (
          await all<{ at: Date }>(
            "SELECT last_activity_at AS at FROM issues WHERE id = $1",
            issueId,
          )
        )[0]?.at,
      ),
    subscribe: async (userId) => {
      await all(
        "INSERT INTO issue_subscriptions (organisation_id, issue_id, user_id) VALUES ($1, $2, $3)",
        f.org,
        f.issue,
        userId,
      );
    },
    notifications: async (issueId) =>
      Number(
        (
          await all<{ count: string }>(
            "SELECT count(*) AS count FROM issue_notifications WHERE issue_id = $1",
            issueId,
          )
        )[0]!.count,
      ),
    setIssueArchived: async (archived) => {
      await all(
        "UPDATE issues SET archived_at = $1 WHERE id = $2",
        archived ? new Date() : null,
        f.issue,
      );
    },
    setProjectArchived: async (archived) => {
      await all(
        "UPDATE projects SET archived_at = $1 WHERE id = $2",
        archived ? new Date() : null,
        f.project,
      );
    },
    setLastActivityAt: async (at) => {
      await all("UPDATE issues SET last_activity_at = $1 WHERE id = $2", new Date(at), f.issue);
    },
    failActivity: async (kind) => {
      await root.client.query(`
        CREATE OR REPLACE FUNCTION fail_evidence_activity() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$;
        CREATE TRIGGER fail_evidence_activity BEFORE INSERT ON issue_activity
          FOR EACH ROW WHEN (NEW.kind = '${kind}') EXECUTE FUNCTION fail_evidence_activity();
      `);
    },
    restoreActivity: async () => {
      await root.client.query(`
        DROP TRIGGER fail_evidence_activity ON issue_activity;
        DROP FUNCTION fail_evidence_activity();
      `);
    },
    designScreenshotReady: (member, ids) =>
      provided(
        Effect.flatMap(Database, (db) =>
          humanApprovalStorePostgres(db, member).readyImage(f.issue, ids, false),
        ),
      ),
    embedded: (member, body, strict) =>
      provided(
        Effect.flatMap(Database, (db) =>
          embeddedOrRefused(localMedia(db, member, f.issue, body, strict), strict),
        ),
      ),
    close: async () => {
      await listener.end();
      await drop();
    },
  };
}

function bodyBytes(response: HttpServerResponse.HttpServerResponse) {
  if (response.body._tag !== "Uint8Array") throw new Error("The response does not carry bytes.");
  return Buffer.from(response.body.body);
}

function evidenceScenarios(open: () => Promise<Harness>) {
  let h: Harness;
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
    const evidence = await h.run(addEvidenceImage(admin, f.issue, entry.id, await shot()));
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

describe("issue evidence on a migrated SQLite file", () => {
  evidenceScenarios(sqliteHarness);
});

describe.skipIf(!testDatabase)("issue evidence on a fresh PostgreSQL database", () => {
  let root: PostgresRoot;
  beforeAll(async () => {
    root = await isolatedDatabase("issue_evidence");
  });
  afterAll(async () => {
    await root.drop();
  });

  evidenceScenarios(() => postgresHarness(root));
});
