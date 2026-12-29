import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, getTableName, inArray, is, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { getTableConfig as getPostgresTableConfig, PgTable } from "drizzle-orm/pg-core";
import { getTableConfig as getSqliteTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import * as postgres from "../src/schema";
import { openSqlite } from "../src/db/sqlite";
import { migrateSqlite } from "../src/db/sqlite-migrations";
import * as sqlite from "../src/db/sqlite-schema";
import {
  type DecisionText,
  decisionTextChanges,
  decisionTextValues,
} from "../src/db/sqlite-decision-text";
import {
  type IssueText,
  issueTextValues,
  workflowStateNameValues,
} from "../src/db/sqlite-issue-text";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { shipNameValues } from "../src/db/sqlite-ship-name";

const migrationsFolder = fileURLToPath(new URL("../drizzle-sqlite", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "subspace-sqlite-schema-"));
  const client = new Database(join(directory, "subspace.sqlite"), { create: true });
  cleanups.push(async () => {
    client.close();
    await rm(directory, { recursive: true, force: true });
  });
  client.run("PRAGMA foreign_keys = ON");
  migrate(drizzle({ client }), { migrationsFolder });
  return client;
}

type Row = Record<string, string | number | null>;

function insert(client: Database, table: string, row: Row) {
  const columns = Object.keys(row);
  client
    .query(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    .run(...Object.values(row));
}

const id = () => crypto.randomUUID();

const issueText = (text: IssueText) => {
  const values = issueTextValues(text);
  return {
    title: values.title,
    title_key: values.titleKey,
    summary: values.summary,
    summary_key: values.summaryKey,
    description: values.description,
    description_key: values.descriptionKey,
  };
};

const stateName = (name: string) => {
  const values = workflowStateNameValues({ name });
  return { name: values.name, name_key: values.nameKey };
};

const shipName = (name: string) => {
  const values = shipNameValues({ name });
  return { name: values.name, name_key: values.nameKey };
};

const agentName = (name: string) => {
  const values = agentNameValues({ name });
  return { display_name: values.displayName, agent_name_key: values.agentNameKey };
};

const decisionText = (text: DecisionText) => {
  const values = decisionTextValues(text);
  return {
    title: values.title,
    title_key: values.titleKey,
    decision: values.decision,
    decision_key: values.decisionKey,
    context: values.context,
    context_key: values.contextKey,
    why: values.why,
    why_key: values.whyKey,
    implications: values.implications,
    implications_key: values.implicationsKey,
    alternatives: values.alternatives,
    alternatives_key: values.alternativesKey,
  };
};

function seedOrganisation(client: Database) {
  const organisationId = id();
  insert(client, "organisations", {
    id: organisationId,
    provider: "workos",
    external_id: organisationId,
  });
  return organisationId;
}

function seedUser(client: Database, organisationId: string, overrides: Row = {}) {
  const userId = id();
  insert(client, "users", {
    id: userId,
    organisation_id: organisationId,
    subject: userId,
    display_name: "Person",
    ...overrides,
  });
  return userId;
}

function seedFleet(client: Database, organisationId: string) {
  const fleetId = id();
  insert(client, "fleets", {
    id: fleetId,
    organisation_id: organisationId,
    slug: fleetId,
    name: "Fleet",
  });
  return fleetId;
}

function seedProject(client: Database, organisationId: string, userId: string) {
  const projectId = id();
  const stateId = id();
  insert(client, "projects", {
    id: projectId,
    organisation_id: organisationId,
    key: projectId.slice(0, 8),
    name: "Project",
    lead_id: userId,
    created_by_user_id: userId,
    default_state_id: stateId,
  });
  insert(client, "workflow_states", {
    id: stateId,
    organisation_id: organisationId,
    project_id: projectId,
    ...stateName("Todo"),
    type: "unstarted",
    position: 1,
  });
  return { projectId, stateId };
}

test("the SQLite draft migration preserves published project revisions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "subspace-draft-upgrade-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const previous = join(directory, "migrations");
  await mkdir(previous);
  const draftMigration = "20261222150357_document_drafts";
  for (const name of await readdir(migrationsFolder)) {
    if (name < draftMigration || name === "legacy")
      await symlink(join(migrationsFolder, name), join(previous, name), "dir");
  }
  const path = join(directory, "subspace.sqlite");
  await Effect.runPromise(migrateSqlite(path, previous));
  using client = new Database(path);
  client.run("PRAGMA foreign_keys = ON");
  const org = seedOrganisation(client);
  const author = seedUser(client, org);
  const { projectId } = seedProject(client, org, author);
  const document = id();
  const revisions = [1, 2].map((number) => ({
    organisation_id: org,
    document_id: document,
    number,
    title: `Title ${number}`,
    content: `Body ${number}`,
    created_at: 1700000000000 + number,
  }));
  const link = { organisation_id: org, document_id: document, project_id: projectId };
  insert(client, "project_documents", {
    id: document,
    organisation_id: org,
    source_project_ids: JSON.stringify([projectId]),
    author_id: author,
    version: 2,
    revision_number: 2,
  });
  insert(client, "project_document_references", link);
  for (const row of revisions) insert(client, "project_document_revisions", row);
  const indexes = client.query("pragma index_list('project_document_revisions')");
  const before = indexes.all();
  expect(before).toMatchObject([{ origin: "pk", unique: 1 }]);
  expect(
    client
      .query(`
    select t.name from sqlite_schema as t, pragma_foreign_key_list(t.name) as f
    where t.type = 'table' and f."table" = 'project_document_revisions'
  `)
      .all(),
  ).toEqual([]);

  await symlink(join(migrationsFolder, draftMigration), join(previous, draftMigration), "dir");
  await Effect.runPromise(migrateSqlite(path, previous));
  expect(client.query("select * from project_document_revisions order by number").all()).toEqual(
    revisions.map((row) => ({ ...row, author_id: null })),
  );
  expect(client.query("select * from project_document_references").all()).toEqual([link]);
  expect(indexes.all()).toEqual(before);
  expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(() =>
    insert(client, "project_document_revisions", {
      ...revisions[0]!,
      number: 3,
      author_id: seedUser(client, seedOrganisation(client)),
    }),
  ).toThrow(/FOREIGN KEY/);
});

function seedIssue(
  client: Database,
  organisationId: string,
  project: { projectId: string; stateId: string },
  userId: string,
  overrides: Row = {},
) {
  const issueId = id();
  insert(client, "issues", {
    id: issueId,
    organisation_id: organisationId,
    project_id: project.projectId,
    number: 1,
    identifier: issueId,
    ...issueText({ title: "Issue", summary: "Summary" }),
    state_id: project.stateId,
    created_by_id: userId,
    ...overrides,
  });
  return issueId;
}

const fingerprint = (digit: string) => digit.repeat(64);

function seedCredential(
  client: Database,
  organisationId: string,
  userId: string,
  overrides: Row = {},
) {
  const credentialId = id();
  insert(client, "agent_credentials", {
    id: credentialId,
    organisation_id: organisationId,
    user_id: userId,
    fingerprint: fingerprint("a"),
    algorithm: "EdDSA",
    certificate: "certificate",
    public_key: "public key",
    scopes: '["api"]',
    ...overrides,
  });
  return credentialId;
}

function failure(action: () => void) {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("The write was accepted, but it should have been refused.");
}

describe("SQLite baseline", () => {
  test("applies to an empty file and passes SQLite's integrity and foreign-key checks", async () => {
    const client = await openDatabase();
    expect(client.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("foreign keys and cascades", () => {
  test("a ship must name a fleet in its own organisation", async () => {
    const client = await openDatabase();
    const home = seedOrganisation(client);
    const other = seedOrganisation(client);
    const fleetId = seedFleet(client, home);

    expect(
      failure(() =>
        insert(client, "ships", {
          id: id(),
          organisation_id: other,
          fleet_id: fleetId,
          ...shipName("Ship"),
        }),
      ),
    ).toContain("FOREIGN KEY constraint failed");
    insert(client, "ships", {
      id: id(),
      organisation_id: home,
      fleet_id: fleetId,
      ...shipName("Ship"),
    });
  });

  test("deleting an organisation removes its rows and leaves another organisation's rows", async () => {
    const client = await openDatabase();
    const doomed = seedOrganisation(client);
    const kept = seedOrganisation(client);
    seedFleet(client, doomed);
    const keptFleet = seedFleet(client, kept);

    client.run("DELETE FROM organisations WHERE id = ?", [doomed]);

    expect(
      client.query("SELECT count(*) AS n FROM fleets WHERE organisation_id = ?").get(doomed),
    ).toEqual({ n: 0 });
    expect(client.query("SELECT id FROM fleets WHERE organisation_id = ?").get(kept)).toEqual({
      id: keptFleet,
    });
  });

  test("a fleet that an agent serves cannot be deleted", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const admin = seedUser(client, organisationId, { role: "admin" });
    const fleetId = seedFleet(client, organisationId);
    seedUser(client, organisationId, {
      role: "member",
      ...agentName("Captain"),
      agent_rank: "captain",
      agent_fleet: "Fleet",
      agent_fleet_id: fleetId,
      agent_model: "model",
      registered_by_id: admin,
    });

    expect(failure(() => client.run("DELETE FROM fleets WHERE id = ?", [fleetId]))).toContain(
      "FOREIGN KEY constraint failed",
    );
  });

  test("deleting an issue removes its comments and labels but keeps the labels", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const issueId = seedIssue(client, organisationId, project, userId);
    const labelId = id();
    insert(client, "labels", {
      id: labelId,
      organisation_id: organisationId,
      name: "bug",
      color: "red",
    });
    insert(client, "issue_labels", {
      organisation_id: organisationId,
      issue_id: issueId,
      label_id: labelId,
    });
    insert(client, "issue_comments", {
      id: id(),
      organisation_id: organisationId,
      issue_id: issueId,
      author_id: userId,
      body: "Comment",
    });

    client.run("DELETE FROM issues WHERE id = ?", [issueId]);

    expect(client.query("SELECT count(*) AS n FROM issue_comments").get()).toEqual({ n: 0 });
    expect(client.query("SELECT count(*) AS n FROM issue_labels").get()).toEqual({ n: 0 });
    expect(client.query("SELECT count(*) AS n FROM labels").get()).toEqual({ n: 1 });
  });

  test("a user who created an issue cannot be deleted", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    seedIssue(client, organisationId, project, userId);

    expect(failure(() => client.run("DELETE FROM users WHERE id = ?", [userId]))).toContain(
      "FOREIGN KEY constraint failed",
    );
  });

  test("a review's document revision must belong to the review's own document", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const issueId = seedIssue(client, organisationId, project, userId);
    const documentId = id();
    insert(client, "project_documents", {
      id: documentId,
      organisation_id: organisationId,
      home_issue_id: issueId,
      author_id: userId,
    });
    insert(client, "issue_documents", {
      id: documentId,
      organisation_id: organisationId,
      original_project_id: project.projectId,
      reference: "SPEC-1",
      type: "spec",
    });
    insert(client, "project_document_revisions", {
      organisation_id: organisationId,
      document_id: documentId,
      number: 1,
      title: "Spec",
      content: "Text",
      author_id: userId,
    });
    const review = (revision: number) => ({
      id: id(),
      organisation_id: organisationId,
      issue_id: issueId,
      kind: "spec",
      model: "model",
      verdict: "approved",
      recorded_by_id: userId,
      document_id: documentId,
      document_revision: revision,
    });

    expect(failure(() => insert(client, "issue_reviews", review(2)))).toContain(
      "FOREIGN KEY constraint failed",
    );
    insert(client, "issue_reviews", review(1));
  });
});

describe("partial uniqueness", () => {
  test("a fingerprint names one active credential, and a revoked credential keeps its row", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const active = seedCredential(client, organisationId, userId);

    expect(failure(() => seedCredential(client, organisationId, userId))).toContain(
      "UNIQUE constraint failed: agent_credentials.fingerprint",
    );
    client.run("UPDATE agent_credentials SET revoked_at = 1 WHERE id = ?", [active]);
    seedCredential(client, organisationId, userId);

    expect(
      client
        .query("SELECT count(*) AS n FROM agent_credentials WHERE fingerprint = ?")
        .get(fingerprint("a")),
    ).toEqual({ n: 2 });
  });

  test("an idempotency key is unique per creator only when it is present", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    seedIssue(client, organisationId, project, userId, { idempotency_key: "key" });
    seedIssue(client, organisationId, project, userId);
    seedIssue(client, organisationId, project, userId);

    expect(
      failure(() => seedIssue(client, organisationId, project, userId, { idempotency_key: "key" })),
    ).toContain(
      "UNIQUE constraint failed: issues.organisation_id, issues.created_by_id, issues.idempotency_key",
    );
  });

  test("agent display names are unique across agents in an organisation, by comparison key", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const admin = seedUser(client, organisationId, { role: "admin" });
    const agent = (name: string, nick: string) => ({
      role: "member",
      ...agentName(name),
      agent_rank: "captain",
      agent_fleet: "Fleet",
      agent_model: "model",
      registered_by_id: admin,
      agent_irc_nick: nick,
      username: nick,
    });
    seedUser(client, organisationId, agent("Captain", "captain-one"));
    seedUser(client, organisationId, { display_name: "Captain" });

    expect(
      failure(() => seedUser(client, organisationId, agent("captain", "captain-two"))),
    ).toContain("UNIQUE constraint failed: users.organisation_id, users.agent_name_key");
    seedUser(client, organisationId, agent("Ärger", "ergo-one"));
    expect(failure(() => seedUser(client, organisationId, agent("ärger", "ergo-two")))).toContain(
      "UNIQUE constraint failed: users.organisation_id, users.agent_name_key",
    );
    const other = seedOrganisation(client);
    const otherAdmin = seedUser(client, other, { role: "admin" });
    seedUser(client, other, { ...agent("captain", "captain-two"), registered_by_id: otherAdmin });
  });

  test("ship names are unique within a fleet by comparison key, across Unicode case", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const fleetId = seedFleet(client, organisationId);
    const otherFleetId = seedFleet(client, organisationId);
    const ship = (fleet: string, name: string) => ({
      id: id(),
      organisation_id: organisationId,
      fleet_id: fleet,
      ...shipName(name),
    });
    insert(client, "ships", ship(fleetId, "Vireo"));
    insert(client, "ships", ship(fleetId, "Ärger"));
    insert(client, "ships", ship(fleetId, "İZMİR"));
    insert(client, "ships", ship(fleetId, "Straße"));

    for (const name of ["vireo", "ÄRGER", "izmir", "STRAẞE"])
      expect(failure(() => insert(client, "ships", ship(fleetId, name)))).toContain(
        "UNIQUE constraint failed: ships.fleet_id, ships.name_key",
      );
    insert(client, "ships", ship(fleetId, "ς"));
    insert(client, "ships", ship(fleetId, "Σ"));
    insert(client, "ships", ship(otherFleetId, "vireo"));
    expect(
      client
        .query("SELECT name, name_key FROM ships WHERE fleet_id = ? AND name_key = 'σ'")
        .all(fleetId),
    ).toEqual([{ name: "Σ", name_key: "σ" }]);
  });

  test("a raw ship without its name key is refused", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const fleetId = seedFleet(client, organisationId);

    expect(
      failure(() =>
        insert(client, "ships", {
          id: id(),
          organisation_id: organisationId,
          fleet_id: fleetId,
          name: "Raw",
        }),
      ),
    ).toContain("NOT NULL constraint failed: ships.name_key");
  });

  test("usernames are unique across people and agents in an organisation, ignoring ASCII case", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    seedUser(client, organisationId, { username: "Alice" });

    expect(failure(() => seedUser(client, organisationId, { username: "alice" }))).toContain(
      "UNIQUE constraint failed: index 'users_username'",
    );
  });
});

describe("validated values", () => {
  test("an agent must name its fleet and model", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const admin = seedUser(client, organisationId, { role: "admin" });

    expect(
      failure(() =>
        seedUser(client, organisationId, {
          role: "member",
          ...agentName("Crew Example"),
          agent_rank: "crew",
          agent_fleet: "Fleet",
          registered_by_id: admin,
        }),
      ),
    ).toContain("CHECK constraint failed: agent_members");
  });

  test("an agent's username is its IRC nick", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const admin = seedUser(client, organisationId, { role: "admin" });

    expect(
      failure(() =>
        seedUser(client, organisationId, {
          role: "member",
          ...agentName("Crew Example"),
          agent_rank: "crew",
          agent_fleet: "Fleet",
          agent_model: "model",
          registered_by_id: admin,
          agent_irc_nick: "crew-one",
          username: "crew-two",
        }),
      ),
    ).toContain("CHECK constraint failed: users_agent_username");
  });

  test("an assigned issue cannot stay ready for agents", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);

    expect(
      failure(() =>
        seedIssue(client, organisationId, project, userId, {
          ready_for_agents: 1,
          assignee_id: userId,
        }),
      ),
    ).toContain("CHECK constraint failed: issues_ready_unassigned");
  });

  test.each(['["api"]', '["irc"]', '["api","irc"]', '["irc","api"]'])(
    "credential scopes accept %s",
    async (scopes) => {
      const client = await openDatabase();
      const organisationId = seedOrganisation(client);
      const userId = seedUser(client, organisationId);
      const credentialId = seedCredential(client, organisationId, userId, { scopes });

      expect(
        client.query("SELECT scopes FROM agent_credentials WHERE id = ?").get(credentialId),
      ).toEqual({
        scopes,
      });
    },
  );

  test.each([
    "[]",
    '["admin"]',
    '["api","irc","api"]',
    '["api",null]',
    "[null]",
    '["api",1]',
    "[1]",
    '["api","admin"]',
    '"api"',
    '{"scope":"api"}',
    "not json",
  ])("credential scopes refuse %s", async (scopes) => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const credentialId = seedCredential(client, organisationId, userId);

    expect(
      failure(() =>
        client.run("UPDATE agent_credentials SET scopes = ? WHERE id = ?", [scopes, credentialId]),
      ),
    ).toMatch(/CHECK constraint failed|malformed JSON/);
  });

  test("JSON columns hold the container their stores write", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);

    expect(
      failure(() =>
        client.run("UPDATE projects SET cycle_settings = '[]' WHERE id = ?", [project.projectId]),
      ),
    ).toContain("CHECK constraint failed: projects_cycle_settings_json");
    expect(
      failure(() =>
        client.run("UPDATE projects SET cycle_settings = 'null' WHERE id = ?", [project.projectId]),
      ),
    ).toContain("CHECK constraint failed: projects_cycle_settings_json");
    expect(
      failure(() =>
        client.run("UPDATE projects SET required_human_approval_types = '{}' WHERE id = ?", [
          project.projectId,
        ]),
      ),
    ).toContain("CHECK constraint failed: projects_required_human_approval_types_json");
    expect(
      failure(() =>
        client.run("UPDATE projects SET cycle_settings = '{' WHERE id = ?", [project.projectId]),
      ),
    ).toMatch(/CHECK constraint failed|malformed JSON/);
  });

  test("upload ownership follows the upload kind", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const issueId = seedIssue(client, organisationId, project, userId);
    const upload = (overrides: Row) => ({
      id: id(),
      organisation_id: organisationId,
      uploaded_by_id: userId,
      file_name: "file.txt",
      content_type: "text/plain",
      size_bytes: 1,
      sha256: fingerprint("b"),
      ...overrides,
    });

    expect(
      failure(() =>
        insert(
          client,
          "uploads",
          upload({ kind: "chat", client_id: id(), expires_at: 1, issue_id: issueId }),
        ),
      ),
    ).toContain("CHECK constraint failed: upload_ownership");
    insert(client, "uploads", upload({ kind: "chat", client_id: id(), expires_at: 1 }));
    insert(client, "uploads", upload({ kind: "image", issue_id: issueId }));
    expect(
      failure(() =>
        insert(client, "uploads", upload({ kind: "image", issue_id: issueId, size_bytes: 0 })),
      ),
    ).toContain("CHECK constraint failed: upload_size");

    // A ready evidence screenshot names its issue and entry; no other kind names an entry.
    const evidenceId = id();
    insert(client, "issue_evidence", {
      id: evidenceId,
      organisation_id: organisationId,
      issue_id: issueId,
      title: "Checkout works",
      created_by_id: userId,
    });
    insert(
      client,
      "uploads",
      upload({ kind: "evidence", issue_id: issueId, evidence_id: evidenceId }),
    );
    for (const state of ["pending", "deleted"])
      insert(client, "uploads", upload({ kind: "evidence", issue_id: issueId, state }));
    const refusals: Row[] = [
      { kind: "evidence", issue_id: issueId, state: "ready" },
      { kind: "evidence", issue_id: issueId, state: "removed" },
      { kind: "evidence", evidence_id: evidenceId },
      { kind: "evidence", issue_id: issueId, evidence_id: evidenceId, client_id: id() },
      { kind: "evidence", issue_id: issueId, evidence_id: evidenceId, expires_at: 1 },
      { kind: "image", issue_id: issueId, evidence_id: evidenceId },
      { kind: "file", issue_id: issueId, evidence_id: evidenceId },
      { kind: "chat", client_id: id(), expires_at: 1, evidence_id: evidenceId },
    ];
    for (const refused of refusals)
      expect(failure(() => insert(client, "uploads", upload(refused)))).toContain(
        "CHECK constraint failed: upload_ownership",
      );
    // The entry must belong to the screenshot's issue.
    const otherIssueId = seedIssue(client, organisationId, project, userId, { number: 2 });
    expect(
      failure(() =>
        insert(
          client,
          "uploads",
          upload({ kind: "evidence", issue_id: otherIssueId, evidence_id: evidenceId }),
        ),
      ),
    ).toContain("FOREIGN KEY constraint failed");
    expect(
      failure(() =>
        insert(client, "issue_evidence", {
          organisation_id: organisationId,
          issue_id: issueId,
          title: "Unknown route",
          created_by_id: userId,
          source: "github",
        }),
      ),
    ).toContain("CHECK constraint failed: issue_evidence_source");
  });

  test("a user's role must be admin or member", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);

    expect(failure(() => seedUser(client, organisationId, { role: "owner" }))).toContain(
      "CHECK constraint failed: users_role",
    );
  });

  test("booleans store only 0 or 1", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);

    expect(
      failure(() => client.run("UPDATE users SET active = 2 WHERE id = ?", [userId])),
    ).toContain("CHECK constraint failed: users_active_bool");
  });

  test("numeric bounds follow the PostgreSQL checks", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);

    expect(
      failure(() =>
        insert(client, "fleets", {
          id: id(),
          organisation_id: organisationId,
          slug: "a",
          name: "a",
          irc_port: 0,
        }),
      ),
    ).toContain("CHECK constraint failed: fleets_irc_port");
    insert(client, "fleets", {
      id: id(),
      organisation_id: organisationId,
      slug: "b",
      name: "b",
      irc_port: 65535,
    });
    expect(
      failure(() => seedIssue(client, organisationId, project, userId, { priority: 5 })),
    ).toContain("CHECK constraint failed: issue_priority");
  });

  test("a calendar date must be a real day", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);

    expect(
      failure(() =>
        client.run("UPDATE projects SET target_date = '2026-02-30' WHERE id = ?", [
          project.projectId,
        ]),
      ),
    ).toContain("CHECK constraint failed: projects_target_date_date");
    client.run("UPDATE projects SET target_date = '2026-02-28' WHERE id = ?", [project.projectId]);
  });

  test.each(["invalid", "", "2026-13-01", "2026-12-02x", "2026-1-2"])(
    "a calendar date refuses malformed text %p, which SQLite's date() reads as NULL",
    async (value) => {
      const client = await openDatabase();
      const organisationId = seedOrganisation(client);
      const userId = seedUser(client, organisationId);
      const project = seedProject(client, organisationId, userId);

      expect(
        failure(() =>
          client.run("UPDATE projects SET target_date = ? WHERE id = ?", [
            value,
            project.projectId,
          ]),
        ),
      ).toContain("CHECK constraint failed: projects_target_date_date");
    },
  );

  test("nullable calendar dates still accept NULL", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);

    client.run("UPDATE projects SET start_date = '2026-12-02', target_date = NULL WHERE id = ?", [
      project.projectId,
    ]);
    client.run("UPDATE projects SET start_date = NULL WHERE id = ?", [project.projectId]);
    expect(
      client
        .query("SELECT start_date, target_date FROM projects WHERE id = ?")
        .get(project.projectId),
    ).toEqual({
      start_date: null,
      target_date: null,
    });
  });
});

describe("comparison keys", () => {
  test("an agent needs a name key and a human cannot reserve one", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const admin = seedUser(client, organisationId, { role: "admin" });
    expect(
      failure(() =>
        seedUser(client, organisationId, {
          display_name: "Crew Example",
          agent_rank: "crew",
          agent_fleet: "Fleet",
          agent_model: "model",
          agent_irc_nick: "crew-example",
          username: "crew-example",
          registered_by_id: admin,
        }),
      ),
    ).toContain("CHECK constraint failed: users_agent_name_key");
    expect(failure(() => seedUser(client, organisationId, agentName("Crew Example")))).toContain(
      "CHECK constraint failed: users_agent_name_key",
    );
  });

  test("a raw issue or workflow state without its comparison keys is refused", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const issue = {
      id: id(),
      organisation_id: organisationId,
      project_id: project.projectId,
      number: 2,
      identifier: "KEY-2",
      state_id: project.stateId,
      created_by_id: userId,
    };

    expect(
      failure(() => insert(client, "issues", { ...issue, title: "Raw", summary: "Raw" })),
    ).toContain("NOT NULL constraint failed: issues.title_key");
    expect(
      failure(() =>
        insert(client, "issues", { ...issue, title: "Raw", title_key: "raw", summary: "Raw" }),
      ),
    ).toContain("NOT NULL constraint failed: issues.summary_key");
    expect(
      failure(() =>
        insert(client, "workflow_states", {
          id: id(),
          organisation_id: organisationId,
          project_id: project.projectId,
          name: "Raw",
          type: "unstarted",
          position: 2,
        }),
      ),
    ).toContain("NOT NULL constraint failed: workflow_states.name_key");
  });

  test("a description key is present exactly when its description is", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const issueId = seedIssue(
      client,
      organisationId,
      project,
      userId,
      issueText({ title: "Issue", summary: "Summary", description: "Body" }),
    );

    expect(
      failure(() => client.query("UPDATE issues SET description = NULL WHERE id = ?").run(issueId)),
    ).toContain("CHECK constraint failed: issues_description_key");
    expect(
      failure(() =>
        client.query("UPDATE issues SET description_key = NULL WHERE id = ?").run(issueId),
      ),
    ).toContain("CHECK constraint failed: issues_description_key");
    expect(
      failure(() =>
        seedIssue(client, organisationId, project, userId, { description_key: "body" }),
      ),
    ).toContain("CHECK constraint failed: issues_description_key");

    client
      .query("UPDATE issues SET description = NULL, description_key = NULL WHERE id = ?")
      .run(issueId);
    expect(
      client.query("SELECT description, description_key FROM issues WHERE id = ?").get(issueId),
    ).toEqual({ description: null, description_key: null });
  });

  test.each([
    "title_key",
    "decision_key",
    "context_key",
    "why_key",
    "implications_key",
    "alternatives_key",
  ])("a raw decision without %s is refused", async (key) => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const row = {
      id: id(),
      organisation_id: organisationId,
      identifier: "D-00001-KEY",
      project_id: project.projectId,
      recorded_by_id: userId,
      decided_on: "2026-12-02",
      made_by_type: "human",
      ...decisionText({ title: "Decision", decision: "Choose the route." }),
    };
    const withoutKey = Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));

    expect(failure(() => insert(client, "project_decisions", withoutKey))).toContain(
      `NOT NULL constraint failed: project_decisions.${key}`,
    );
    insert(client, "project_decisions", row);
  });

  test("a decision's text and key change together, and a cleared text keeps an empty key", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);
    const decisionId = id();
    insert(client, "project_decisions", {
      id: decisionId,
      organisation_id: organisationId,
      identifier: "D-00001-KEY",
      project_id: project.projectId,
      recorded_by_id: userId,
      decided_on: "2026-12-02",
      made_by_type: "human",
      ...decisionText({ title: "Decision", decision: "Choose the route.", why: "Fewer steps" }),
    });

    const changes = decisionTextChanges({ context: "Ärger", why: "" });
    client
      .query(
        "UPDATE project_decisions SET context = ?, context_key = ?, why = ?, why_key = ? WHERE id = ?",
      )
      .run(changes.context!, changes.contextKey!, changes.why!, changes.whyKey!, decisionId);

    expect(
      client
        .query(
          "SELECT title_key, context, context_key, why, why_key FROM project_decisions WHERE id = ?",
        )
        .get(decisionId),
    ).toEqual({
      title_key: "decision",
      context: "Ärger",
      context_key: "ärger",
      why: "",
      why_key: "",
    });
    expect(decisionTextChanges({ title: "Älpha" })).toMatchObject({
      titleKey: "älpha",
      decision: undefined,
      decisionKey: undefined,
    });
  });
});

describe("identifiers and defaults", () => {
  test("Effect SQLite binds UUIDs canonically but leaves text comparisons bytewise", async () => {
    const client = await openDatabase();
    const organisation = "2d0e5c1a-0000-4000-8000-000000000001";
    const fleet = "2d0e5c1a-0000-4000-8000-000000000002";
    const renamedFleet = "2d0e5c1a-0000-4000-8000-000000000003";
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(client.filename);
          yield* db.insert(sqlite.organisations).values({
            id: organisation.toUpperCase(),
            provider: "dev",
            externalId: "uuid-codec-fixture",
          });
          yield* db.insert(sqlite.fleets).values({
            id: fleet.toUpperCase(),
            organisationId: organisation.toUpperCase(),
            slug: "example",
            name: "Example",
          });
          const rows = yield* db
            .update(sqlite.fleets)
            .set({ id: renamedFleet.toUpperCase() })
            .where(inArray(sqlite.fleets.id, [fleet.toUpperCase()]))
            .returning({ id: sqlite.fleets.id, organisationId: sqlite.fleets.organisationId });
          expect(rows).toEqual([{ id: renamedFleet, organisationId: organisation }]);

          const found = yield* db
            .select({ id: sqlite.fleets.id })
            .from(sqlite.fleets)
            .where(eq(sqlite.fleets.id, renamedFleet.toUpperCase()));
          expect(found).toEqual([{ id: renamedFleet }]);
          const textMatch = yield* db
            .select({ id: sqlite.fleets.id })
            .from(sqlite.fleets)
            .where(eq(sql`${sqlite.fleets.id}`, renamedFleet.toUpperCase()));
          expect(textMatch).toEqual([]);
        }),
      ),
    );
  });

  test("identifiers are canonical lower-case UUID text", async () => {
    const client = await openDatabase();

    expect(
      failure(() =>
        insert(client, "organisations", {
          id: "2D0E5C1A-0000-4000-8000-000000000000",
          provider: "workos",
          external_id: "upper",
        }),
      ),
    ).toContain("CHECK constraint failed: organisations_id_uuid");
  });

  test("project document sources are canonical UUIDs on insert and update", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const authorId = seedUser(client, organisationId);
    const documentId = id();
    const valid = [id(), id()];
    const row = { id: documentId, organisation_id: organisationId, author_id: authorId };

    expect(
      failure(() =>
        insert(client, "project_documents", {
          ...row,
          source_project_ids: JSON.stringify([valid[0], "not-a-uuid"]),
        }),
      ),
    ).toContain("project_documents_source_project_ids_uuid");
    insert(client, "project_documents", { ...row, source_project_ids: JSON.stringify(valid) });
    const update = client.query("UPDATE project_documents SET source_project_ids = ? WHERE id = ?");
    expect(failure(() => update.run(JSON.stringify([valid[0], null]), documentId))).toContain(
      "project_documents_source_project_ids_uuid",
    );
    expect(
      client
        .query("SELECT source_project_ids AS sources FROM project_documents WHERE id = ?")
        .get(documentId),
    ).toEqual({ sources: JSON.stringify(valid) });
  });

  test("an identifier cannot be NULL, which SQLite would otherwise allow in a text primary key", async () => {
    const client = await openDatabase();

    expect(
      failure(() =>
        insert(client, "organisations", { id: null, provider: "workos", external_id: "missing" }),
      ),
    ).toContain("NOT NULL constraint failed: organisations.id");
  });

  test("a generated identifier is a version 4 UUID in canonical text", async () => {
    const client = await openDatabase();
    insert(client, "organisations", { provider: "workos", external_id: "generated" });

    const row = client.query("SELECT id FROM organisations").get() as { id: string };
    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("JSON defaults match the PostgreSQL defaults", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const project = seedProject(client, organisationId, userId);

    const row = client
      .query("SELECT cycle_settings, required_human_approval_types FROM projects WHERE id = ?")
      .get(project.projectId) as { cycle_settings: string; required_human_approval_types: string };
    expect(JSON.parse(row.cycle_settings)).toEqual(postgres.defaultCycleSchedule);
    expect(JSON.parse(row.required_human_approval_types)).toEqual([]);
  });

  test("timestamps default to epoch milliseconds and read back as dates", async () => {
    const client = await openDatabase();
    const organisationId = seedOrganisation(client);
    const userId = seedUser(client, organisationId);
    const before = Date.now();
    const project = seedProject(client, organisationId, userId);

    expect(
      client
        .query("SELECT typeof(created_at) AS kind FROM projects WHERE id = ?")
        .get(project.projectId),
    ).toEqual({
      kind: "integer",
    });
    const [row] = drizzle({ client }).select().from(sqlite.projects).all();
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(Math.abs((row?.createdAt.getTime() ?? 0) - before)).toBeLessThan(60_000);
  });
});

describe("PostgreSQL schema conformance", () => {
  const postgresTables = Object.entries(postgres).flatMap(([name, value]) =>
    is(value, PgTable) ? [[name, value] as const] : [],
  );
  const sqliteTables = new Map(
    Object.entries(sqlite).flatMap(([name, value]) =>
      is(value, SQLiteTable) ? [[name, getSqliteTableConfig(value)] as const] : [],
    ),
  );
  const names = (columns: { name: string }[]) =>
    columns
      .map((column) => column.name)
      .sort()
      .join(",");

  function shape(
    config: ReturnType<typeof getPostgresTableConfig> | ReturnType<typeof getSqliteTableConfig>,
  ) {
    return {
      name: config.name,
      columns: config.columns
        .map((column) => {
          const isArray = "dimensions" in column && Number(column.dimensions) > 0;
          const values = isArray ? "" : (column.enumValues ?? []).join("|");
          return `${column.name}:${column.notNull}:${values}`;
        })
        .sort(),
      primary: [
        ...config.columns.filter((column) => column.primary).map((column) => column.name),
        ...config.primaryKeys.map((key) => names(key.columns)),
      ].sort(),
      unique: config.uniqueConstraints
        .map((unique) => `${unique.getName()}:${names(unique.columns)}`)
        .sort(),
      foreign: config.foreignKeys
        .map((key) => {
          const reference = key.reference();
          return `${names(reference.columns)}>${getTableName(reference.foreignTable)}(${names(reference.foreignColumns)}) ${key.onDelete ?? "no action"}`;
        })
        .sort(),
      indexes: config.indexes
        .map((index) => {
          const columns = index.config.columns.map((column) =>
            "name" in column ? column.name : "expression",
          );
          return `${index.config.unique ? "unique" : "index"}:${index.config.where ? "partial" : "full"}:${columns.join(",")}`;
        })
        .sort(),
    };
  }

  test("SQLite keeps the PostgreSQL table layout apart from declared SQLite comparison keys", () => {
    expect([...sqliteTables.keys()].sort()).toEqual(postgresTables.map(([name]) => name).sort());

    const expected: Record<string, unknown> = {};
    const actual: Record<string, unknown> = {};
    for (const [name, table] of postgresTables) {
      const pg = getPostgresTableConfig(table);
      const layout = shape(pg);
      if (name === "projectDocumentTypes") {
        layout.columns = [...layout.columns, "name_key:true:"].sort();
        layout.indexes = layout.indexes
          .map((index) =>
            index === "unique:full:organisation_id,expression"
              ? "unique:full:organisation_id,name_key"
              : index,
          )
          .sort();
      }
      if (name === "issueViews") {
        layout.columns = [...layout.columns, "name_key:true:"].sort();
        layout.indexes = layout.indexes
          .map((index) =>
            index === "unique:full:organisation_id,owner_id,expression"
              ? "unique:full:organisation_id,owner_id,name_key"
              : index,
          )
          .sort();
      }
      if (name === "issues") {
        // SQLite already stores created_at in milliseconds. PostgreSQL extracts that
        // sort key in the priority index so cursors have the same precision.
        layout.indexes = layout.indexes
          .map((index) =>
            index === "index:full:organisation_id,expression,expression,expression,id"
              ? "index:full:organisation_id,expression,expression,created_at,id"
              : index,
          )
          .sort();
        layout.columns = [
          ...layout.columns,
          "description_key:false:",
          "summary_key:true:",
          "title_key:true:",
        ].sort();
      }
      if (name === "states") {
        layout.columns = [...layout.columns, "name_key:true:"].sort();
      }
      if (name === "users") {
        layout.columns = [...layout.columns, "agent_name_key:false:"].sort();
        layout.indexes[layout.indexes.indexOf("unique:partial:organisation_id,expression")] =
          "unique:partial:organisation_id,agent_name_key";
        layout.indexes.sort();
      }
      if (name === "ships") {
        layout.columns = [...layout.columns, "name_key:true:"].sort();
        layout.indexes = layout.indexes
          .map((index) =>
            index === "unique:full:fleet_id,expression" ? "unique:full:fleet_id,name_key" : index,
          )
          .sort();
      }
      if (name === "decisions") {
        layout.columns = [
          ...layout.columns,
          "alternatives_key:true:",
          "context_key:true:",
          "decision_key:true:",
          "implications_key:true:",
          "title_key:true:",
          "why_key:true:",
        ].sort();
      }
      expected[pg.name] = layout;
      actual[pg.name] = shape(sqliteTables.get(name)!);
    }
    expect(actual).toEqual(expected);
  });

  test("every PostgreSQL enum, boolean, date and JSON column is constrained in migrated SQLite", async () => {
    const client = await openDatabase();
    const ddl = new Map(
      client
        .query("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => {
          const { name, sql } = row as { name: string; sql: string };
          return [name, sql.toLowerCase()];
        }),
    );
    const missing: string[] = [];
    for (const [, table] of postgresTables) {
      const pg = getPostgresTableConfig(table);
      const create = ddl.get(pg.name) ?? "";
      for (const column of pg.columns) {
        const quoted = `"${column.name}"`;
        const isArray = "dimensions" in column && Number(column.dimensions) > 0;
        const constraints: string[] = [];
        if (column.enumValues?.length && !isArray) constraints.push(`${quoted} in (`);
        if (column.columnType === "PgBoolean") constraints.push(`${quoted} in (0, 1)`);
        if (column.columnType === "PgDateString") constraints.push(`${quoted} is date(${quoted})`);
        if (column.columnType === "PgJsonb") constraints.push(`json_valid(${quoted})`);
        for (const constraint of constraints) {
          if (!create.includes(constraint.toLowerCase()))
            missing.push(`${pg.name}.${column.name}: ${constraint}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("every PostgreSQL check, UUID column and named index has a SQLite counterpart", () => {
    const missing: Record<string, string[]> = {};
    for (const [name, table] of postgresTables) {
      const pg = getPostgresTableConfig(table);
      const lite = sqliteTables.get(name)!;
      const checks = new Set(lite.checks.map((check) => check.name));
      const indexes = new Set(lite.indexes.map((index) => index.config.name));
      const absent = [
        ...pg.checks.map((check) => check.name).filter((check) => !checks.has(check)),
        ...pg.columns
          .filter((column) => column.columnType === "PgUUID")
          // SQLite checks elements of JSON UUID arrays in triggers, covered above.
          .filter((column) => !("dimensions" in column && Number(column.dimensions) > 0))
          .map((column) => `${pg.name}_${column.name}_uuid`)
          .filter((check) => !checks.has(check)),
        ...pg.indexes.flatMap((index) =>
          index.config.name && !indexes.has(index.config.name) ? [index.config.name] : [],
        ),
      ];
      if (absent.length) missing[name] = absent;
    }
    expect(missing).toEqual({});
  });
});
