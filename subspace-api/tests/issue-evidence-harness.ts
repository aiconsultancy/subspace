import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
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
import { localMedia } from "../src/issue-media";
import * as postgres from "../src/schema";
import { Storage, storage } from "../src/storage";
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
  /** A second issue in the same project, for writes that must stay on their own issue. */
  readonly otherIssue: string;
};

export type EvidenceHarness = {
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
  /** Each upload's replay key, by upload ID. */
  readonly uploadKeys: (issueId: string) => Promise<Record<string, string | null>>;
  readonly lastActivityAt: (issueId: string) => Promise<number>;
  /** Subscribes a person to the fixture issue, so any inbox activity on it would notify them. */
  readonly subscribe: (userId: string) => Promise<void>;
  readonly notifications: (issueId: string) => Promise<number>;
  readonly setIssueArchived: (archived: boolean) => Promise<void>;
  readonly setProjectArchived: (archived: boolean) => Promise<void>;
  readonly ageUpload: (uploadId: string) => Promise<void>;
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

export const id = () => crypto.randomUUID();
export const sorted = (values: readonly string[]) => [...values].sort();
export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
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
    otherIssue: id(),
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
    otherIssue: {
      id: f.otherIssue,
      organisationId: f.org,
      projectId: f.project,
      number: 2,
      identifier: "EVI-2",
      title: "Show other work",
      summary: "Another issue in the same project",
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
    yield* db
      .insert(sqlite.issues)
      .values(
        [rows.issue, rows.otherIssue].map((issue) => ({ ...issue, ...issueTextValues(issue) })),
      );
  });
}

function seedPostgres(db: (typeof Database)["Service"], rows: ReturnType<typeof plan>) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.users).values([...rows.people, ...rows.agents]);
    yield* db.insert(postgres.projects).values(rows.projects);
    yield* db.insert(postgres.states).values(rows.states);
    yield* db.insert(postgres.issues).values([rows.issue, rows.otherIssue]);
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

async function sqliteHarness(): Promise<EvidenceHarness> {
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
    uploadKeys: async (issueId) =>
      Object.fromEntries(
        all<{ id: string; key: string | null }>(
          "SELECT id, idempotency_key AS key FROM uploads WHERE issue_id = ?",
          issueId,
        ).map((row) => [row.id, row.key]),
      ),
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
    ageUpload: async (uploadId) => {
      const past = Date.now() - 7_200_000;
      raw.run("UPDATE uploads SET created_at = ?, write_lease_until = ? WHERE id = ?", [
        past,
        past,
        uploadId,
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

async function postgresHarness(root: PostgresRoot): Promise<EvidenceHarness> {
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
    uploadKeys: async (issueId) =>
      Object.fromEntries(
        (
          await all<{ id: string; key: string | null }>(
            "SELECT id, idempotency_key AS key FROM uploads WHERE issue_id = $1",
            issueId,
          )
        ).map((row) => [row.id, row.key]),
      ),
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
    ageUpload: async (uploadId) => {
      await all(
        "UPDATE uploads SET created_at = $1, write_lease_until = $1 WHERE id = $2",
        new Date(Date.now() - 7_200_000),
        uploadId,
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

export function testEvidenceOnBothEngines(
  name: string,
  scenarios: (open: () => Promise<EvidenceHarness>) => void,
) {
  describe(`${name} on a migrated SQLite file`, () => {
    scenarios(sqliteHarness);
  });

  describe.skipIf(!testDatabase)(`${name} on a fresh PostgreSQL database`, () => {
    let root: PostgresRoot;
    beforeAll(async () => {
      root = await isolatedDatabase("issue_evidence");
    });
    afterAll(async () => {
      await root.drop();
    });

    scenarios(() => postgresHarness(root));
  });
}
