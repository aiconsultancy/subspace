import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member } from "../src/identity";
import { changeProjectMember } from "../src/project-members";
import { streamAccess, type Update } from "../src/updates";
import { withSqlite } from "./local-sqlite";

const id = () => crypto.randomUUID();
const created = new Date("2026-12-02T09:00:00.000Z");

type Project = { readonly id: string; readonly stateId: string };
type Fixture = {
  readonly org: string;
  readonly admin: string;
  readonly viewer: string;
  readonly home: Project;
  readonly other: Project;
  readonly issue: string;
};

function seedProject(
  db: SqliteDatabase,
  organisationId: string,
  leadId: string,
  key: string,
  initiativeId: string,
) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId,
      key,
      name: `${key} project`,
      leadId,
      createdByUserId: leadId,
      defaultStateId: stateId,
      initiativeId,
    });
    yield* db.insert(sqlite.states).values({
      id: stateId,
      organisationId,
      projectId,
      ...workflowStateNameValues({ name: "Todo" }),
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    return { id: projectId, stateId } satisfies Project;
  });
}

/** An organisation in scoped mode: the viewer is a Viewer of Alpha, which holds only the home project. */
function seed(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const admin = id();
    const viewer = id();
    const alpha = id();
    const bravo = id();
    yield* db.insert(sqlite.organisations).values({
      id: org,
      provider: "dev",
      externalId: `stream-${org}`,
      initiativeAccessMode: "scoped",
    });
    yield* db.insert(sqlite.users).values([
      {
        id: admin,
        organisationId: org,
        subject: `${admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin",
      },
      {
        id: viewer,
        organisationId: org,
        subject: `${viewer}@example.com`,
        displayName: "Vic Viewer",
        role: "member",
      },
    ]);
    yield* db.insert(sqlite.initiatives).values([
      { id: alpha, organisationId: org, name: "Alpha", ownerId: admin },
      { id: bravo, organisationId: org, name: "Bravo", ownerId: admin },
    ]);
    yield* db.insert(sqlite.initiativeMemberships).values({
      organisationId: org,
      initiativeId: alpha,
      userId: viewer,
      role: "viewer",
    });
    const home = yield* seedProject(db, org, admin, "HOM", alpha);
    const other = yield* seedProject(db, org, admin, "OTH", bravo);
    const issue = id();
    yield* db.insert(sqlite.issues).values({
      id: issue,
      organisationId: org,
      projectId: home.id,
      number: 1,
      identifier: "HOM-1",
      ...issueTextValues({ title: "Visible work", summary: "Example summary" }),
      stateId: home.stateId,
      createdById: admin,
    });
    return { org, admin, viewer, home, other, issue } satisfies Fixture;
  });
}

function memberOf(organisationId: string, userId: string, role: "admin" | "member"): Member {
  return {
    id: userId,
    organisationId,
    subject: `${userId}@example.com`,
    email: null,
    displayName: "Example",
    role,
    tokenRole: null,
    active: true,
    agentRank: null,
    agentFleet: null,
    agentFleetId: null,
    agentShipId: null,
    agentShip: null,
    agentModel: null,
    agentIrcNick: null,
    username: null,
    registeredById: null,
    deactivatedById: null,
    deactivatedAt: null,
    version: 1,
    createdAt: created,
    updatedAt: created,
  };
}

const readAccess = (
  db: SqliteDatabase,
  member: Member,
  requested: ReadonlySet<string>,
  update?: Update,
) =>
  streamAccess(member, requested, update).pipe(
    Effect.provideService(SelectedDatabase, {
      backend: "sqlite",
      ...sqliteIssueActivity(db, () => Effect.void),
    }),
  );

describe("the SQLite stream access", () => {
  test("a project grant exposes only that project and its revocation changes the stream scope", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const admin = memberOf(fixture.org, fixture.admin, "admin");
        const viewer = memberOf(fixture.org, fixture.viewer, "member");
        const requested = new Set([fixture.home.id, fixture.other.id]);
        const selected = {
          backend: "sqlite" as const,
          ...sqliteIssueActivity(db, () => Effect.void),
        };
        yield* db
          .delete(sqlite.initiativeMemberships)
          .where(eq(sqlite.initiativeMemberships.userId, fixture.viewer));
        const grant = yield* changeProjectMember(
          admin,
          fixture.home.id,
          viewer.id,
          1,
          "viewer",
        ).pipe(Effect.provideService(SelectedDatabase, selected));
        expect(grant.member?.role).toBe("viewer");
        const before = yield* readAccess(db, viewer, requested);
        expect([...before.projects]).toEqual([fixture.home.id]);

        yield* changeProjectMember(admin, fixture.home.id, viewer.id, grant.version, null).pipe(
          Effect.provideService(SelectedDatabase, selected),
        );
        const after = yield* readAccess(db, viewer, requested);
        expect(after.projects.size).toBe(0);
        expect(after.fingerprint).not.toBe(before.fingerprint);
      }),
    );
  });

  test("a scoped reader sees its initiatives' projects and loses them when its membership is revoked", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const viewer = memberOf(fixture.org, fixture.viewer, "member");
        const requested = new Set([fixture.home.id, fixture.other.id]);

        const before = yield* readAccess(db, viewer, requested);
        expect([...before.projects]).toEqual([fixture.home.id]);

        yield* db
          .delete(sqlite.initiativeMemberships)
          .where(eq(sqlite.initiativeMemberships.userId, fixture.viewer));
        const after = yield* readAccess(db, viewer, requested);
        expect(after.projects.size).toBe(0);
        expect(after.fingerprint).not.toBe(before.fingerprint);
      }),
    );
  });

  test("an issue update reaches a scoped reader only while its project is visible", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const viewer = memberOf(fixture.org, fixture.viewer, "member");
        const requested = new Set([fixture.home.id, fixture.other.id]);
        const change = {
          projectKey: "HOM",
          issueId: fixture.issue,
          identifier: "HOM-1",
          parentIdentifier: null,
          version: 2,
          action: "issueUpdated",
          actorType: "human" as const,
          occurredAt: "2026-12-02T09:00:00.000Z",
        };

        const visible = yield* readAccess(db, viewer, requested, {
          event: "issueChanged",
          projectId: fixture.home.id,
          data: change,
        });
        expect(visible.data).toMatchObject({ identifier: "HOM-1", version: 2 });

        const hidden = yield* readAccess(db, viewer, requested, {
          event: "issueChanged",
          projectId: fixture.other.id,
          data: { ...change, projectKey: "OTH", identifier: "OTH-1" },
        });
        expect(hidden.data).toBeNull();

        const unrequested = yield* readAccess(db, viewer, new Set(), {
          event: "issueChanged",
          projectId: fixture.home.id,
          data: change,
        });
        expect(unrequested.data).toBeNull();
      }),
    );
  });

  test("an administrator reads every requested project in scoped mode", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const admin = memberOf(fixture.org, fixture.admin, "admin");
        const requested = new Set([fixture.home.id, fixture.other.id]);

        const access = yield* readAccess(db, admin, requested);
        expect(access.projects).toEqual(requested);
      }),
    );
  });

  test("organisation mode grants every requested project", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        yield* db
          .update(sqlite.organisations)
          .set({ initiativeAccessMode: "organisation" })
          .where(eq(sqlite.organisations.id, fixture.org));
        const viewer = memberOf(fixture.org, fixture.viewer, "member");
        const requested = new Set([fixture.home.id, fixture.other.id]);

        const access = yield* readAccess(db, viewer, requested);
        expect(access.projects).toEqual(requested);
        expect(access.mode).toBe("organisation");
      }),
    );
  });

  test("a source-side issueMoved notice does not disclose the hidden destination identifier", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const fixture = yield* seed(db);
        const viewer = memberOf(fixture.org, fixture.viewer, "member");
        const requested = new Set([fixture.home.id]);
        yield* db
          .update(sqlite.issues)
          .set({
            projectId: fixture.other.id,
            stateId: fixture.other.stateId,
            identifier: "OTH-42",
            number: 42,
          })
          .where(eq(sqlite.issues.id, fixture.issue));

        const movedNotice: Update = {
          event: "issueChanged",
          projectId: fixture.home.id,
          data: {
            projectKey: "HOM",
            issueId: fixture.issue,
            identifier: "OTH-42",
            parentIdentifier: null,
            version: 2,
            action: "issueMoved",
            actorType: "human",
            occurredAt: created.toISOString(),
          },
        };
        const moved = yield* readAccess(db, viewer, requested, movedNotice);
        expect(moved.data).toBeNull();
      }),
    );
  });
});
