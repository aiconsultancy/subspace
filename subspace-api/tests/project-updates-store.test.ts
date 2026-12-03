import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { lockIssues } from "../src/issues";
import { changeProjectUpdate, listProjectUpdates } from "../src/planning";
import * as postgres from "../src/schema";
import type { ProjectUpdateStore } from "../src/stores/project-updates/contract";
import { projectUpdatesPostgres } from "../src/stores/project-updates/postgres";
import {
  changeProjectUpdateWith,
  type ProjectUpdateListQuery,
  type ProjectUpdateWrite,
} from "../src/stores/project-updates/policy";
import {
  changeProjectUpdateSqlite,
  listProjectUpdatesSqlite,
  projectUpdatesSqlite,
} from "../src/stores/project-updates/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";
import { scopeProjectForContributor } from "./scoped-project-fixture";

type Health = "onTrack" | "atRisk" | "offTrack";
type Role = "admin" | "lead" | "editor" | "captain" | "inactive" | "foreign";
type Update = {
  id: string;
  projectId: string;
  body: string | null;
  health: Health;
  previousHealth: Health | null;
  version: number;
  createdAt: string;
  contentIncluded: boolean;
  editedAt: string | null;
  author: { userId: string; displayName: string; kind: "human" | "agent" };
  mentions: {
    userId: string;
    status: string;
    displayName: string | null;
    role: string | null;
    reason: string | null;
  }[];
};
type Save = { update: Update; outcome: "created" | "updated" | "unchanged"; mentionOutcome: null };
type Page = { items: Update[]; nextCursor: string | null };
type Seed = {
  id: string;
  projectId: string;
  authorId: string;
  body: string;
  health: Health;
  createdAt: Date;
};
type Backend = {
  org: string;
  members: Record<Role, Member>;
  projects: { web: string; archived: string; foreign: string };
  write: (
    member: Member,
    reference: string,
    input: ProjectUpdateWrite,
    failAudit?: boolean,
  ) => Effect.Effect<Save, unknown>;
  list: (
    member: Member,
    reference: string,
    query?: ProjectUpdateListQuery,
  ) => Effect.Effect<Page, unknown>;
  seed: (update: Seed) => Effect.Effect<void, unknown>;
  setCreatedAt: (id: string, at: Date) => Effect.Effect<void, unknown>;
  health: (projectId: string) => Effect.Effect<Health | null, unknown>;
  updateCount: (projectId: string) => Effect.Effect<number, unknown>;
  auditCount: () => Effect.Effect<number, unknown>;
  scope: () => Effect.Effect<void, unknown>;
};

const at = new Date("2026-12-01T10:00:00.000Z");
const earlier = new Date("2026-11-30T10:00:00.000Z");
const mention = (id: string) => `@[Member](member:${id})`;
const update = (
  projectId: string,
  authorId: string,
  body: string,
  health: Health,
  createdAt: Date,
): Seed => ({ id: crypto.randomUUID(), projectId, authorId, body, health, createdAt });

function fixture() {
  const org = crypto.randomUUID();
  const foreignOrg = crypto.randomUUID();
  const ids = Object.fromEntries(
    ["admin", "lead", "editor", "captain", "inactive", "foreign"].map((role) => [
      role,
      crypto.randomUUID(),
    ]),
  ) as Record<Role, string>;
  const projects = {
    web: crypto.randomUUID(),
    archived: crypto.randomUUID(),
    foreign: crypto.randomUUID(),
  };
  return {
    org,
    ids,
    projects,
    organisations: [org, foreignOrg].map((id) => ({
      id,
      provider: "dev" as const,
      externalId: id,
    })),
    users: [
      {
        id: ids.admin,
        organisationId: org,
        subject: `${ids.admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin" as const,
      },
      {
        id: ids.lead,
        organisationId: org,
        subject: `${ids.lead}@example.com`,
        displayName: "Lee Lead",
      },
      {
        id: ids.editor,
        organisationId: org,
        subject: `${ids.editor}@example.com`,
        displayName: "Eve Editor",
      },
      {
        id: ids.captain,
        organisationId: org,
        subject: `${ids.captain}@agents.example.com`,
        ...agentNameValues({ name: "Orion Agent" }),
        agentRank: "captain" as const,
        agentFleet: "alpha",
        agentModel: "example-model",
        agentIrcNick: "orion-agent",
        username: "orion-agent",
        registeredById: ids.admin,
      },
      {
        id: ids.inactive,
        organisationId: org,
        subject: `${ids.inactive}@example.com`,
        displayName: "Ian Inactive",
        active: false,
      },
      {
        id: ids.foreign,
        organisationId: foreignOrg,
        subject: `${ids.foreign}@example.com`,
        displayName: "Fay Foreign",
        role: "admin" as const,
      },
    ],
    projectRows: [
      {
        id: projects.web,
        organisationId: org,
        key: "WEB",
        name: "Web",
        leadId: ids.lead,
        createdByUserId: ids.admin,
        defaultStateId: crypto.randomUUID(),
      },
      {
        id: projects.archived,
        organisationId: org,
        key: "OLD",
        name: "Old",
        leadId: ids.admin,
        createdByUserId: ids.admin,
        defaultStateId: crypto.randomUUID(),
        archivedAt: new Date("2026-11-01T00:00:00.000Z"),
        archivedByUserId: ids.admin,
      },
      {
        id: projects.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: ids.foreign,
        createdByUserId: ids.foreign,
        defaultStateId: crypto.randomUUID(),
      },
    ],
  };
}

function auditFailure(store: ProjectUpdateStore): ProjectUpdateStore {
  return {
    ...store,
    audit: (member, fields) =>
      Effect.andThen(
        store.audit(member, fields),
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "test audit",
            params: undefined,
            cause: new Error("failed before commit"),
          }),
        ),
      ),
  };
}

function membersById(rows: readonly Member[], ids: Record<Role, string>): Record<Role, Member> {
  const at = (id: string) => rows.find((row) => row.id === id)!;
  return {
    admin: at(ids.admin),
    lead: at(ids.lead),
    editor: at(ids.editor),
    captain: at(ids.captain),
    inactive: at(ids.inactive),
    foreign: at(ids.foreign),
  };
}

function sqliteBackend(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const rows = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.projects).values(data.projectRows);
    return {
      org: data.org,
      members: membersById(rows, data.ids),
      projects: data.projects,
      scope: () =>
        scopeProjectForContributor((statement) => db.run(statement), {
          organisationId: data.org,
          projectId: data.projects.web,
          ownerId: data.ids.admin,
          contributorId: data.ids.editor,
        }),
      write: (member, reference, input, failAudit = false) =>
        failAudit
          ? db.transaction((tx) =>
              changeProjectUpdateWith(
                auditFailure(projectUpdatesSqlite(tx)),
                member,
                reference,
                input,
              ),
            )
          : changeProjectUpdateSqlite(db, member, reference, input),
      list: (member, reference, query = {}) =>
        listProjectUpdatesSqlite(db, member, reference, query),
      seed: (row) =>
        db.insert(sqlite.projectUpdates).values({
          ...row,
          organisationId: data.org,
          version: 1,
          editedAt: null,
          updatedAt: row.createdAt,
        }),
      setCreatedAt: (id, createdAt) =>
        db.update(sqlite.projectUpdates).set({ createdAt }).where(eq(sqlite.projectUpdates.id, id)),
      health: (projectId) =>
        db
          .select({ health: sqlite.projects.health })
          .from(sqlite.projects)
          .where(eq(sqlite.projects.id, projectId))
          .pipe(Effect.map(([row]) => row?.health ?? null)),
      updateCount: (projectId) =>
        db
          .select({ id: sqlite.projectUpdates.id })
          .from(sqlite.projectUpdates)
          .where(eq(sqlite.projectUpdates.projectId, projectId))
          .pipe(Effect.map((found) => found.length)),
      auditCount: () =>
        db
          .select({ id: sqlite.auditLogs.id })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, data.org))
          .pipe(Effect.map((found) => found.length)),
    } satisfies Backend;
  });
}

function postgresBackend(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const rows = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.projects).values(data.projectRows);
    return {
      org: data.org,
      members: membersById(rows, data.ids),
      projects: data.projects,
      scope: () =>
        scopeProjectForContributor((statement) => db.execute(statement), {
          organisationId: data.org,
          projectId: data.projects.web,
          ownerId: data.ids.admin,
          contributorId: data.ids.editor,
        }),
      write: (member, reference, input, failAudit = false) =>
        failAudit
          ? db.transaction((tx) =>
              Effect.andThen(
                lockIssues(tx, member),
                changeProjectUpdateWith(
                  auditFailure(projectUpdatesPostgres(tx)),
                  member,
                  reference,
                  input,
                ),
              ),
            )
          : changeProjectUpdate(member, reference, input).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
            ),
      list: (member, reference, query = {}) =>
        listProjectUpdates(member, reference, query).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      seed: (row) =>
        db.insert(postgres.projectUpdates).values({
          ...row,
          organisationId: data.org,
          version: 1,
          editedAt: null,
          updatedAt: row.createdAt,
        }),
      setCreatedAt: (id, createdAt) =>
        db
          .update(postgres.projectUpdates)
          .set({ createdAt })
          .where(eq(postgres.projectUpdates.id, id)),
      health: (projectId) =>
        db
          .select({ health: postgres.projects.health })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, projectId))
          .pipe(Effect.map(([row]) => row?.health ?? null)),
      updateCount: (projectId) =>
        db
          .select({ id: postgres.projectUpdates.id })
          .from(postgres.projectUpdates)
          .where(eq(postgres.projectUpdates.projectId, projectId))
          .pipe(Effect.map((found) => found.length)),
      auditCount: () =>
        db
          .select({ id: postgres.auditLogs.id })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, data.org))
          .pipe(Effect.map((found) => found.length)),
    } satisfies Backend;
  });
}

function cases(run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
  test("lists newest first, breaks timestamp ties by ID and pages every update once", () =>
    run((b) =>
      Effect.gen(function* () {
        const web = b.projects.web;
        const author = b.members.editor.id;
        const rows = [
          update(web, author, "First", "onTrack", at),
          update(web, author, "Second", "atRisk", at),
          update(web, author, "Third", "offTrack", at),
          update(web, author, "Older", "onTrack", earlier),
        ];
        for (const row of rows) yield* b.seed(row);
        const expected = [...rows].sort(
          (left, right) =>
            right.createdAt.valueOf() - left.createdAt.valueOf() || (left.id < right.id ? -1 : 1),
        );
        const all = yield* b.list(b.members.editor, "WEB", { limit: 10 });
        expect(all.items.map(({ id }) => id)).toEqual(expected.map(({ id }) => id));
        expect(all.items.map(({ previousHealth }) => previousHealth)).toEqual(
          expected.map((_, index) => expected[index + 1]?.health ?? null),
        );

        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = yield* b.list(b.members.editor, "WEB", { limit: 2, cursor });
          seen.push(...page.items.map(({ id }) => id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual(expected.map(({ id }) => id));
      }),
    ));

  test("returns one update, omits content on request and resolves mention statuses", () =>
    run((b) =>
      Effect.gen(function* () {
        const { editor, inactive, lead } = b.members;
        const row = update(
          b.projects.web,
          editor.id,
          `Mentions ${mention(editor.id)} and ${mention(inactive.id)}`,
          "onTrack",
          at,
        );
        yield* b.seed(row);
        const shown = yield* b.list(lead, "WEB", { updateId: row.id });
        expect(shown.items).toMatchObject([
          {
            id: row.id,
            body: row.body,
            contentIncluded: true,
            previousHealth: null,
            author: { userId: editor.id, kind: "human" },
          },
        ]);
        expect(shown.items[0]?.mentions).toEqual([
          {
            userId: editor.id,
            status: "canRead",
            displayName: "Eve Editor",
            role: "human",
            reason: null,
          },
          { userId: inactive.id, status: "notMember", displayName: null, role: null, reason: null },
        ]);
        const omitted = yield* b.list(lead, "WEB", { updateId: row.id, includeContent: false });
        expect(omitted.items).toMatchObject([
          { id: row.id, body: null, contentIncluded: false, mentions: [] },
        ]);
      }),
    ));

  test("creates, edits and removes updates with versions, unchanged saves, health and audit", () =>
    run((b) =>
      Effect.gen(function* () {
        const { editor } = b.members;
        const web = b.projects.web;
        const created = yield* b.write(editor, "WEB", {
          create: { body: "On track", health: "onTrack" },
        });
        expect(created).toMatchObject({
          outcome: "created",
          update: { body: "On track", version: 1, health: "onTrack", previousHealth: null },
        });
        expect(yield* b.health(web)).toBe("onTrack");
        expect(yield* b.auditCount()).toBe(1);

        const risk = yield* b.write(editor, "WEB", {
          create: { body: "Risk", health: "atRisk" },
        });
        expect(risk).toMatchObject({
          outcome: "created",
          update: { body: "Risk", previousHealth: "onTrack" },
        });
        expect(yield* b.health(web)).toBe("atRisk");
        expect(yield* b.auditCount()).toBe(2);

        // Exercise an older update, regardless of whether the two writes shared a millisecond.
        yield* b.setCreatedAt(created.update.id, new Date(Date.parse(risk.update.createdAt) - 1));

        const unchanged = yield* b.write(editor, "WEB", {
          id: risk.update.id,
          edit: { version: 1, body: "Risk", health: "atRisk" },
        });
        expect(unchanged).toMatchObject({ outcome: "unchanged", update: { version: 1 } });
        expect(yield* b.auditCount()).toBe(2);

        const older = yield* b.write(editor, "WEB", {
          id: created.update.id,
          edit: { version: 1, health: "offTrack" },
        });
        expect(older).toMatchObject({
          outcome: "updated",
          update: { version: 2, health: "offTrack" },
        });
        expect(yield* b.health(web)).toBe("atRisk");
        expect(yield* b.auditCount()).toBe(3);

        const revised = yield* b.write(editor, "WEB", {
          id: risk.update.id,
          edit: { version: 1, body: "Revised" },
        });
        expect(revised).toMatchObject({
          outcome: "updated",
          update: { version: 2, body: "Revised", editedAt: expect.any(String) },
        });
        expect(yield* b.health(web)).toBe("atRisk");
        expect(yield* b.auditCount()).toBe(4);

        expect(
          yield* Effect.flip(
            b.write(editor, "WEB", { id: risk.update.id, edit: { version: 1, body: "Late" } }),
          ),
        ).toMatchObject({ status: 409, currentVersion: 2 });
        expect(
          yield* Effect.flip(b.write(editor, "WEB", { id: risk.update.id, remove: 1 })),
        ).toMatchObject({ status: 409, currentVersion: 2 });
        expect(yield* b.auditCount()).toBe(4);

        const removed = yield* b.write(editor, "WEB", { id: risk.update.id, remove: 2 });
        expect(removed).toMatchObject({ outcome: "updated", update: { body: "Revised" } });
        expect(yield* b.health(web)).toBe("offTrack");
        expect(yield* b.auditCount()).toBe(5);

        yield* b.write(editor, "WEB", { id: created.update.id, remove: 2 });
        expect(yield* b.health(web)).toBeNull();
        expect(yield* b.updateCount(web)).toBe(0);
        expect(yield* b.auditCount()).toBe(6);
      }),
    ));

  test("denies changes by members who did not write the update and allows the author, lead and administrator", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, lead, editor, captain } = b.members;
        const note = yield* b.write(admin, "WEB", {
          create: { body: "Admin note", health: "onTrack" },
        });
        const id = note.update.id;
        expect(
          yield* Effect.flip(b.write(editor, "WEB", { id, edit: { version: 1, body: "Edited" } })),
        ).toMatchObject({ status: 403 });
        expect(
          yield* Effect.flip(b.write(captain, "WEB", { id, edit: { version: 1, body: "Edited" } })),
        ).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(b.write(editor, "WEB", { id, remove: 1 }))).toMatchObject({
          status: 403,
        });
        expect(
          yield* b.write(lead, "WEB", { id, edit: { version: 1, body: "Lead edit" } }),
        ).toMatchObject({ outcome: "updated", update: { body: "Lead edit", version: 2 } });

        const own = yield* b.write(captain, "WEB", {
          create: { body: "Captain note", health: "atRisk" },
        });
        expect(
          yield* b.write(captain, "WEB", {
            id: own.update.id,
            edit: { version: 1, body: "Captain edit" },
          }),
        ).toMatchObject({ outcome: "updated", update: { body: "Captain edit" } });

        const mine = yield* b.write(editor, "WEB", {
          create: { body: "Editor note", health: "atRisk" },
        });
        expect(yield* b.write(admin, "WEB", { id: mine.update.id, remove: 1 })).toMatchObject({
          outcome: "updated",
        });
        expect(yield* b.updateCount(b.projects.web)).toBe(2);
      }),
    ));

  test("uses refreshed membership rather than a stale administrator role for update changes", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, editor } = b.members;
        yield* b.scope();
        const row = update(b.projects.web, admin.id, "Original", "onTrack", at);
        yield* b.seed(row);
        const staleMember = { ...editor, role: "admin" as const };
        for (const input of [
          { id: row.id, edit: { version: 1, body: "Changed", health: "atRisk" } },
          { id: row.id, remove: 1 },
        ] satisfies ProjectUpdateWrite[])
          expect(yield* Effect.flip(b.write(staleMember, "WEB", input))).toMatchObject({
            status: 403,
          });
        expect((yield* b.list(admin, "WEB")).items).toMatchObject([
          { id: row.id, body: "Original", version: 1 },
        ]);
        expect(yield* b.updateCount(b.projects.web)).toBe(1);
        expect(yield* b.health(b.projects.web)).toBeNull();
        expect(yield* b.auditCount()).toBe(0);
      }),
    ));

  test("refuses changes to archived projects and still lists their updates", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const archived = b.projects.archived;
        const existing = update(archived, admin.id, "Archived note", "onTrack", at);
        yield* b.seed(existing);
        expect(
          yield* Effect.flip(b.write(admin, "OLD", { create: { body: "New", health: "atRisk" } })),
        ).toMatchObject({
          status: 409,
          detail: "Unarchive the project before changing its planning records.",
        });
        expect(
          yield* Effect.flip(
            b.write(admin, "OLD", { id: existing.id, edit: { version: 1, body: "Changed" } }),
          ),
        ).toMatchObject({ status: 409 });
        expect(
          yield* Effect.flip(b.write(admin, "OLD", { id: existing.id, remove: 1 })),
        ).toMatchObject({ status: 409 });
        expect((yield* b.list(admin, "OLD")).items.map(({ body }) => body)).toEqual([
          "Archived note",
        ]);
        expect(yield* b.health(archived)).toBeNull();
        expect(yield* b.updateCount(archived)).toBe(1);
        expect(yield* b.auditCount()).toBe(0);
      }),
    ));

  test("refuses projects outside the organisation or unknown to it", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, foreign } = b.members;
        for (const reference of [b.projects.foreign, "FOR", "NOPE"]) {
          expect(yield* Effect.flip(b.list(admin, reference))).toMatchObject({
            status: 404,
            detail: "Project not found.",
          });
          expect(
            yield* Effect.flip(
              b.write(admin, reference, { create: { body: "Other", health: "onTrack" } }),
            ),
          ).toMatchObject({ status: 404 });
        }
        expect(yield* Effect.flip(b.list(foreign, "WEB"))).toMatchObject({ status: 404 });
        expect(
          yield* Effect.flip(
            b.write(foreign, "WEB", { create: { body: "Other", health: "onTrack" } }),
          ),
        ).toMatchObject({ status: 404 });
        expect(yield* b.updateCount(b.projects.web)).toBe(0);
      }),
    ));

  test("validates new mentions and keeps mentions already in the old text", () =>
    run((b) =>
      Effect.gen(function* () {
        const { editor, inactive, foreign } = b.members;
        expect(
          yield* Effect.flip(
            b.write(editor, "WEB", {
              create: { body: `Hi ${mention(inactive.id)}`, health: "onTrack" },
            }),
          ),
        ).toMatchObject({ status: 400 });
        expect(
          yield* Effect.flip(
            b.write(editor, "WEB", {
              create: { body: `Hi ${mention(foreign.id)}`, health: "onTrack" },
            }),
          ),
        ).toMatchObject({ status: 400 });

        const kept = update(
          b.projects.web,
          editor.id,
          `Keep ${mention(inactive.id)}`,
          "onTrack",
          earlier,
        );
        yield* b.seed(kept);
        expect(
          yield* b.write(editor, "WEB", { id: kept.id, edit: { version: 1, health: "atRisk" } }),
        ).toMatchObject({ outcome: "updated", update: { body: kept.body, health: "atRisk" } });
        expect(
          yield* Effect.flip(
            b.write(editor, "WEB", {
              id: kept.id,
              edit: {
                version: 2,
                body: `Keep ${mention(inactive.id)} and ${mention(foreign.id)}`,
              },
            }),
          ),
        ).toMatchObject({ status: 400 });

        const thanks = yield* b.write(editor, "WEB", {
          create: { body: `Thanks ${mention(editor.id)}`, health: "onTrack" },
        });
        expect(thanks).toMatchObject({
          outcome: "created",
          update: { mentions: [{ userId: editor.id, status: "canRead" }] },
        });
      }),
    ));

  test("a stale edit leaves the first edit intact", () =>
    run((b) =>
      Effect.gen(function* () {
        const { editor } = b.members;
        const created = yield* b.write(editor, "WEB", {
          create: { body: "Base", health: "onTrack" },
        });
        const id = created.update.id;
        expect(
          yield* b.write(editor, "WEB", { id, edit: { version: 1, body: "First writer" } }),
        ).toMatchObject({ outcome: "updated", update: { version: 2 } });
        expect(
          yield* Effect.flip(
            b.write(editor, "WEB", { id, edit: { version: 1, body: "Second writer" } }),
          ),
        ).toMatchObject({ status: 409, currentVersion: 2 });
        expect((yield* b.list(editor, "WEB")).items).toMatchObject([
          { body: "First writer", version: 2 },
        ]);
        expect(yield* b.auditCount()).toBe(2);
      }),
    ));

  test("rolls back the update, its project health and its audit record when the audit write fails", () =>
    run((b) =>
      Effect.gen(function* () {
        const { editor } = b.members;
        const web = b.projects.web;
        const base = yield* b.write(editor, "WEB", {
          create: { body: "Base", health: "onTrack" },
        });
        const id = base.update.id;
        expect(yield* b.auditCount()).toBe(1);
        expect(
          yield* Effect.flip(
            b.write(editor, "WEB", { create: { body: "Lost", health: "offTrack" } }, true),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(
          yield* Effect.flip(
            b.write(
              editor,
              "WEB",
              { id, edit: { version: 1, body: "Lost edit", health: "atRisk" } },
              true,
            ),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* Effect.flip(b.write(editor, "WEB", { id, remove: 1 }, true))).toBeInstanceOf(
          EffectDrizzleQueryError,
        );
        expect(yield* b.updateCount(web)).toBe(1);
        expect(yield* b.health(web)).toBe("onTrack");
        expect((yield* b.list(editor, "WEB")).items).toMatchObject([
          { id, body: "Base", version: 1 },
        ]);
        expect(yield* b.auditCount()).toBe(1);
      }),
    ));
}

describe("SQLite project updates", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));

  test("a write needs the write lock and a list reads the last committed snapshot", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db);
        const { editor } = b.members;
        const row = update(b.projects.web, editor.id, "Committed", "onTrack", at);
        yield* b.seed(row);
        const writer = new SqliteFile(path);
        try {
          writer.run("BEGIN IMMEDIATE");
          writer.run("UPDATE project_updates SET body = 'Uncommitted' WHERE id = ?", [row.id]);
          yield* db.$client`PRAGMA busy_timeout = 10`;
          const blocked = yield* Effect.flip(
            b.write(editor, "WEB", { id: row.id, edit: { version: 1, body: "Blocked" } }),
          );
          expect(blocked).not.toHaveProperty("status");
          expect((yield* b.list(editor, "WEB")).items).toMatchObject([
            { body: "Committed", version: 1 },
          ]);
        } finally {
          writer.run("ROLLBACK");
          writer.close();
        }
        expect(
          yield* b.write(editor, "WEB", { id: row.id, edit: { version: 1, body: "Allowed" } }),
        ).toMatchObject({ outcome: "updated", update: { body: "Allowed", version: 2 } });
      }),
    ));

  test("a rolled-back change leaves no orphaned rows or foreign-key violations", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db);
        yield* Effect.flip(
          b.write(b.members.editor, "WEB", { create: { body: "Lost", health: "onTrack" } }, true),
        );
        expect(yield* b.updateCount(b.projects.web)).toBe(0);
        expect(yield* db.$client`PRAGMA foreign_key_check`).toEqual([]);
      }),
    ));
});

/**
 * Holds the organisation row lock that a project update write takes until `request` waits for it,
 * runs `during`, then releases the lock. Count waiters from `observer` so each query sees current
 * activity rather than reusing a statistics snapshot from the lock holder's transaction.
 */
async function lockOrganisationWhile<T>(
  url: string,
  observer: pg.Client,
  organisationId: string,
  request: () => Promise<T>,
  during: () => Promise<unknown>,
) {
  const barrier = new pg.Client({ connectionString: url });
  await barrier.connect();
  try {
    await barrier.query("BEGIN");
    await barrier.query("SELECT id FROM organisations WHERE id = $1 FOR UPDATE", [organisationId]);
    const pending = request();
    pending.catch(() => {});
    for (let attempt = 0; ; attempt++) {
      const { rows } = await observer.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (rows[0].n > 0) break;
      if (attempt > 100) throw new Error("No request waited for the organisation lock.");
      await Bun.sleep(25);
    }
    await during();
    await barrier.query("COMMIT");
    return await pending;
  } finally {
    await barrier.end();
  }
}

describe.skipIf(!testDatabase)("PostgreSQL project updates", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>> | undefined;
  beforeAll(async () => {
    database = await isolatedDatabase("project_updates_store");
  });
  afterAll(async () => {
    await database?.drop();
  });

  cases((use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db), use)).pipe(
        Effect.provide(databaseLayer(database!.url)),
      ),
    ),
  );

  test("a version bump committed while an edit waits for the organisation lock makes the edit stale", async () => {
    const url = database!.url;
    await Effect.runPromise(
      Effect.flatMap(Database, (db) =>
        Effect.gen(function* () {
          const b = yield* postgresBackend(db);
          const { editor } = b.members;
          const created = yield* b.write(editor, "WEB", {
            create: { body: "Base", health: "onTrack" },
          });
          const id = created.update.id;
          const pending = yield* Effect.promise(() =>
            lockOrganisationWhile(
              url,
              database!.client,
              b.org,
              () =>
                Effect.runPromise(
                  Effect.flip(
                    changeProjectUpdate(editor, "WEB", {
                      id,
                      edit: { version: 1, body: "Stale" },
                    }),
                  ).pipe(Effect.provide(databaseLayer(url))),
                ),
              () =>
                database!.client.query(
                  "UPDATE project_updates SET version = 2, body = 'Concurrent' WHERE id = $1",
                  [id],
                ),
            ),
          );
          expect(pending).toMatchObject({ status: 409, currentVersion: 2 });
          expect((yield* b.list(editor, "WEB")).items).toMatchObject([
            { body: "Concurrent", version: 2 },
          ]);
          expect(yield* b.auditCount()).toBe(1);
        }),
      ).pipe(Effect.provide(databaseLayer(url))),
    );
  });
});
